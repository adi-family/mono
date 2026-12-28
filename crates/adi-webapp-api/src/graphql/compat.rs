//! Schema-drift compatibility for GraphQL requests and responses.
//!
//! ADI machines in a fleet and clients (panel UI, `AdiFleet`, CLI) frequently run different
//! versions, so a request may select output fields or pass optional `InputObject` fields that
//! the target server's schema does not define yet. Standard GraphQL validation rejects the whole
//! operation on any unknown field — breaking queries and mutations alike.
//!
//! This module provides two complementary layers:
//! 1. **Server-side** ([`sanitize_request_for_local_schema`]): strips unknown selection fields
//!    and unknown `InputObject` fields against this server's schema before execution, while still
//!    letting genuinely missing root operations (whose selection set becomes empty) fail normally.
//! 2. **Proxy-side** ([`extract_remote_unknown_fields`] and [`strip_denied_fields_from_body`]):
//!    identifies validation-time unknown-field errors from older remote nodes (when `data` is
//!    null/absent so the operation never executed) and rewrites the GraphQL payload so the proxy
//!    can retry safely and cache the unsupported fields for subsequent calls.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::sync::OnceLock;

use async_graphql::{
    Request as GqlRequest, Value as GqlValue,
    parser::{parse_query, parse_schema, types as ast},
};
use async_graphql_value::Value as AstValue;

/// Unwrapped shape of a GraphQL input type (ignoring nullability).
#[derive(Debug, Clone)]
enum InputTypeShape {
    Named(String),
    List(Box<InputTypeShape>),
}

impl InputTypeShape {
    fn from_ast(base: &ast::BaseType) -> Self {
        match base {
            ast::BaseType::Named(name) => Self::Named(name.to_string()),
            ast::BaseType::List(inner) => Self::List(Box::new(Self::from_ast(&inner.base))),
        }
    }

    fn innermost_named(&self) -> &str {
        match self {
            Self::Named(name) => name.as_str(),
            Self::List(inner) => inner.innermost_named(),
        }
    }
}

#[derive(Debug, Clone)]
struct FieldInfo {
    return_type: String,
    args: HashMap<String, InputTypeShape>,
}

/// Indexed view of a GraphQL schema's object, interface, union, and input object types.
#[derive(Debug)]
struct SchemaCatalog {
    query_type: String,
    mutation_type: Option<String>,
    objects: HashMap<String, HashMap<String, FieldInfo>>,
    inputs: HashMap<String, HashMap<String, InputTypeShape>>,
    unions: HashMap<String, HashSet<String>>,
}

impl SchemaCatalog {
    fn from_sdl(sdl: &str) -> Self {
        let mut query_type = String::from("Query");
        let mut mutation_type = None;
        let mut objects: HashMap<String, HashMap<String, FieldInfo>> = HashMap::new();
        let mut inputs: HashMap<String, HashMap<String, InputTypeShape>> = HashMap::new();
        let mut unions: HashMap<String, HashSet<String>> = HashMap::new();

        if let Ok(doc) = parse_schema(sdl) {
            for def in doc.definitions {
                match def {
                    ast::TypeSystemDefinition::Schema(schema) => {
                        if let Some(q) = schema.node.query {
                            query_type = q.node.to_string();
                        }
                        if let Some(m) = schema.node.mutation {
                            mutation_type = Some(m.node.to_string());
                        }
                    }
                    ast::TypeSystemDefinition::Type(ty) => {
                        let name = ty.node.name.node.to_string();
                        match ty.node.kind {
                            ast::TypeKind::Object(obj) => {
                                insert_object_fields(&mut objects, name, obj.fields);
                            }
                            ast::TypeKind::Interface(iface) => {
                                insert_object_fields(&mut objects, name, iface.fields);
                            }
                            ast::TypeKind::InputObject(input) => {
                                let entry = inputs.entry(name).or_default();
                                for field in input.fields {
                                    entry.insert(
                                        field.node.name.node.to_string(),
                                        InputTypeShape::from_ast(&field.node.ty.node.base),
                                    );
                                }
                            }
                            ast::TypeKind::Union(u) => {
                                let entry = unions.entry(name).or_default();
                                for member in u.members {
                                    entry.insert(member.node.to_string());
                                }
                            }
                            ast::TypeKind::Scalar | ast::TypeKind::Enum(_) => {}
                        }
                    }
                    ast::TypeSystemDefinition::Directive(_) => {}
                }
            }
        }

        // Fall back to standard root type names if SDL omitted an explicit `schema { ... }` block.
        if !objects.contains_key(&query_type) && objects.contains_key("QueryRoot") {
            query_type = String::from("QueryRoot");
        }
        if mutation_type.is_none() {
            if objects.contains_key("MutationRoot") {
                mutation_type = Some(String::from("MutationRoot"));
            } else if objects.contains_key("Mutation") {
                mutation_type = Some(String::from("Mutation"));
            }
        }

        Self {
            query_type,
            mutation_type,
            objects,
            inputs,
            unions,
        }
    }

    fn root_type(&self, op_ty: ast::OperationType) -> Option<&str> {
        match op_ty {
            ast::OperationType::Query => Some(self.query_type.as_str()),
            ast::OperationType::Mutation => self.mutation_type.as_deref(),
            ast::OperationType::Subscription => None,
        }
    }
}

fn insert_object_fields(
    objects: &mut HashMap<String, HashMap<String, FieldInfo>>,
    type_name: String,
    fields: Vec<async_graphql::Positioned<ast::FieldDefinition>>,
) {
    let entry = objects.entry(type_name).or_default();
    for field in fields {
        let return_type = InputTypeShape::from_ast(&field.node.ty.node.base)
            .innermost_named()
            .to_string();
        let mut args = HashMap::new();
        for arg in field.node.arguments {
            args.insert(
                arg.node.name.node.to_string(),
                InputTypeShape::from_ast(&arg.node.ty.node.base),
            );
        }
        entry.insert(
            field.node.name.node.to_string(),
            FieldInfo { return_type, args },
        );
    }
}

fn local_catalog() -> &'static SchemaCatalog {
    static CATALOG: OnceLock<SchemaCatalog> = OnceLock::new();
    CATALOG.get_or_init(|| SchemaCatalog::from_sdl(&super::schema_sdl()))
}

// MARK: Server-side sanitization (against local AppSchema)

/// Strip selection fields and `InputObject` fields unknown to this server's schema before
/// execution.
///
/// Leaves the request unchanged when every field is already known, when the query fails to parse,
/// or when stripping would empty the selected root operation (so truly unsupported root operations
/// still report GraphQL's standard unknown-field error).
pub fn sanitize_request_for_local_schema(request: &mut GqlRequest) {
    sanitize_request_for_schema(request, local_catalog());
}

fn sanitize_request_for_schema(request: &mut GqlRequest, catalog: &SchemaCatalog) {
    let Ok(mut doc) = parse_query(&request.query) else {
        return;
    };

    // Prune unknown InputObject fields from variables first (only for known InputObject types).
    prune_variables_for_schema(
        &doc,
        request.operation_name.as_deref(),
        &mut request.variables,
        catalog,
    );

    let mut doc_changed = false;

    // 1. Prune every fragment definition against its declared type condition.
    let mut empty_fragments: HashSet<String> = HashSet::new();
    for (frag_name, frag) in &mut doc.fragments {
        let on_type = frag.node.type_condition.node.on.node.as_str();
        if catalog.objects.contains_key(on_type) {
            prune_selection_set_for_schema(
                &mut frag.node.selection_set.node,
                on_type,
                catalog,
                &empty_fragments,
                &mut doc_changed,
            );
        } else if !catalog.unions.contains_key(on_type)
            && !frag.node.selection_set.node.items.is_empty()
        {
            frag.node.selection_set.node.items.clear();
            doc_changed = true;
        }
        if frag.node.selection_set.node.items.is_empty() {
            empty_fragments.insert(frag_name.to_string());
        }
    }

    propagate_empty_fragments(&mut doc.fragments, &mut empty_fragments, &mut doc_changed);

    // 3. Prune operations; abort rewriting the query if a selected operation becomes empty.
    let target_op = request.operation_name.as_deref();
    match &mut doc.operations {
        ast::DocumentOperations::Single(op) => {
            prune_var_defaults_for_schema(
                &mut op.node.variable_definitions,
                catalog,
                &mut doc_changed,
            );
            if let Some(root_type) = catalog.root_type(op.node.ty) {
                prune_selection_set_for_schema(
                    &mut op.node.selection_set.node,
                    root_type,
                    catalog,
                    &empty_fragments,
                    &mut doc_changed,
                );
            }
            if op.node.selection_set.node.items.is_empty() {
                return;
            }
        }
        ast::DocumentOperations::Multiple(ops) => {
            let mut emptied_unselected = Vec::new();
            for (name, op) in ops.iter_mut() {
                let is_selected = target_op.is_none_or(|t| t == name.as_str());
                prune_var_defaults_for_schema(
                    &mut op.node.variable_definitions,
                    catalog,
                    &mut doc_changed,
                );
                if let Some(root_type) = catalog.root_type(op.node.ty) {
                    prune_selection_set_for_schema(
                        &mut op.node.selection_set.node,
                        root_type,
                        catalog,
                        &empty_fragments,
                        &mut doc_changed,
                    );
                }
                if op.node.selection_set.node.items.is_empty() {
                    if is_selected {
                        return;
                    }
                    emptied_unselected.push(name.clone());
                }
            }
            for name in emptied_unselected {
                ops.remove(&name);
                doc_changed = true;
            }
        }
    }

    if !doc_changed {
        return;
    }

    finalize_pruned_document(&mut doc, &empty_fragments);
    request.query = print_document(&doc);
}

fn prune_selection_set_for_schema(
    set: &mut ast::SelectionSet,
    parent_type: &str,
    catalog: &SchemaCatalog,
    empty_fragments: &HashSet<String>,
    changed: &mut bool,
) {
    let Some(type_fields) = catalog.objects.get(parent_type) else {
        return;
    };
    let mut kept = Vec::with_capacity(set.items.len());
    for mut item in std::mem::take(&mut set.items) {
        match &mut item.node {
            ast::Selection::Field(field) => {
                let name = field.node.name.node.as_str();
                if name.starts_with("__") {
                    kept.push(item);
                    continue;
                }
                let Some(info) = type_fields.get(name) else {
                    *changed = true;
                    continue;
                };
                for (arg_name, arg_val) in &mut field.node.arguments {
                    if let Some(arg_shape) = info.args.get(arg_name.node.as_str())
                        && prune_ast_value_for_schema(&mut arg_val.node, arg_shape, catalog)
                    {
                        *changed = true;
                    }
                }
                let had_sub = !field.node.selection_set.node.items.is_empty();
                if had_sub {
                    prune_selection_set_for_schema(
                        &mut field.node.selection_set.node,
                        &info.return_type,
                        catalog,
                        empty_fragments,
                        changed,
                    );
                    if field.node.selection_set.node.items.is_empty() {
                        *changed = true;
                        continue;
                    }
                }
                kept.push(item);
            }
            ast::Selection::FragmentSpread(spread) => {
                if empty_fragments.contains(spread.node.fragment_name.node.as_str()) {
                    *changed = true;
                    continue;
                }
                kept.push(item);
            }
            ast::Selection::InlineFragment(inline) => {
                let target_type = inline
                    .node
                    .type_condition
                    .as_ref()
                    .map_or(parent_type, |tc| tc.node.on.node.as_str());
                if catalog.objects.contains_key(target_type) {
                    prune_selection_set_for_schema(
                        &mut inline.node.selection_set.node,
                        target_type,
                        catalog,
                        empty_fragments,
                        changed,
                    );
                } else if !catalog.unions.contains_key(target_type) {
                    inline.node.selection_set.node.items.clear();
                    *changed = true;
                }
                if inline.node.selection_set.node.items.is_empty() {
                    *changed = true;
                    continue;
                }
                kept.push(item);
            }
        }
    }
    set.items = kept;
}

fn prune_var_defaults_for_schema(
    var_defs: &mut [async_graphql::Positioned<ast::VariableDefinition>],
    catalog: &SchemaCatalog,
    changed: &mut bool,
) {
    for var_def in var_defs {
        let Some(default_val) = var_def.node.default_value.as_mut() else {
            continue;
        };
        let shape = InputTypeShape::from_ast(&var_def.node.var_type.node.base);
        if prune_const_value_for_schema(&mut default_val.node, &shape, catalog) {
            *changed = true;
        }
    }
}

fn prune_variables_for_schema(
    doc: &ast::ExecutableDocument,
    operation_name: Option<&str>,
    variables: &mut async_graphql::Variables,
    catalog: &SchemaCatalog,
) {
    if variables.is_empty() {
        return;
    }
    for (op_name, op) in doc.operations.iter() {
        if let (Some(name), Some(target)) = (op_name, operation_name)
            && name.as_str() != target
        {
            continue;
        }
        for var_def in &op.node.variable_definitions {
            let shape = InputTypeShape::from_ast(&var_def.node.var_type.node.base);
            if !catalog.inputs.contains_key(shape.innermost_named()) {
                continue;
            }
            if let Some(val) = variables.get_mut(&var_def.node.name.node) {
                prune_const_value_for_schema(val, &shape, catalog);
            }
        }
    }
}

fn prune_const_value_for_schema(
    value: &mut GqlValue,
    shape: &InputTypeShape,
    catalog: &SchemaCatalog,
) -> bool {
    match shape {
        InputTypeShape::List(inner) => match value {
            GqlValue::List(items) => {
                let mut changed = false;
                for item in items {
                    if prune_const_value_for_schema(item, inner, catalog) {
                        changed = true;
                    }
                }
                changed
            }
            other => prune_const_value_for_schema(other, inner, catalog),
        },
        InputTypeShape::Named(type_name) => {
            let Some(allowed) = catalog.inputs.get(type_name.as_str()) else {
                return false;
            };
            let GqlValue::Object(map) = value else {
                return false;
            };
            let before = map.len();
            map.retain(|k, _| allowed.contains_key(k.as_str()));
            let mut changed = map.len() != before;
            for (k, v) in map.iter_mut() {
                if let Some(field_shape) = allowed.get(k.as_str())
                    && prune_const_value_for_schema(v, field_shape, catalog)
                {
                    changed = true;
                }
            }
            changed
        }
    }
}

fn prune_ast_value_for_schema(
    value: &mut AstValue,
    shape: &InputTypeShape,
    catalog: &SchemaCatalog,
) -> bool {
    match shape {
        InputTypeShape::List(inner) => match value {
            AstValue::List(items) => {
                let mut changed = false;
                for item in items {
                    if prune_ast_value_for_schema(item, inner, catalog) {
                        changed = true;
                    }
                }
                changed
            }
            other => prune_ast_value_for_schema(other, inner, catalog),
        },
        InputTypeShape::Named(type_name) => {
            let Some(allowed) = catalog.inputs.get(type_name.as_str()) else {
                return false;
            };
            let AstValue::Object(map) = value else {
                return false;
            };
            let before = map.len();
            map.retain(|k, _| allowed.contains_key(k.as_str()));
            let mut changed = map.len() != before;
            for (k, v) in map.iter_mut() {
                if let Some(field_shape) = allowed.get(k.as_str())
                    && prune_ast_value_for_schema(v, field_shape, catalog)
                {
                    changed = true;
                }
            }
            changed
        }
    }
}

// MARK: Proxy-side compatibility (older remote nodes)

/// An unknown-field validation error returned by a remote GraphQL server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoteUnknownField {
    /// Output selection field rejected during validation, e.g.
    /// `Unknown field "reactions" on type "Message".`
    Output {
        type_name: String,
        field: String,
        locations: Vec<(usize, usize)>,
    },
    /// Input object field rejected during validation, e.g.
    /// `Invalid value for argument "input", unknown field "extra" of type "SendMessageInput"`
    Input { type_name: String, field: String },
}

/// Set of output and input fields known to be absent on a remote node.
#[derive(Debug, Clone, Default)]
pub struct RemoteFieldDenylist {
    pub output_fields: HashMap<String, HashSet<String>>,
    pub input_fields: HashMap<String, HashSet<String>>,
}

impl RemoteFieldDenylist {
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.output_fields.is_empty() && self.input_fields.is_empty()
    }

    pub fn insert(&mut self, item: &RemoteUnknownField) {
        match item {
            RemoteUnknownField::Output {
                type_name, field, ..
            } => {
                self.output_fields
                    .entry(type_name.clone())
                    .or_default()
                    .insert(field.clone());
            }
            RemoteUnknownField::Input { type_name, field } => {
                self.input_fields
                    .entry(type_name.clone())
                    .or_default()
                    .insert(field.clone());
            }
        }
    }
}

/// Extract unknown-field validation errors from a remote GraphQL HTTP 200 JSON response.
///
/// Returns an empty list whenever `data` is non-null (meaning execution already ran, so retrying
/// a mutation would not be safe) or when no errors match unknown-field patterns.
#[must_use]
pub fn extract_remote_unknown_fields(response_body: &str) -> Vec<RemoteUnknownField> {
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(response_body) else {
        return Vec::new();
    };
    if parsed.get("data").is_some_and(|d| !d.is_null()) {
        return Vec::new();
    }
    let Some(errors) = parsed.get("errors").and_then(serde_json::Value::as_array) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for err in errors {
        let Some(msg) = err.get("message").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let locations = parse_error_locations(err.get("locations"));
        if let Some(parsed_err) = parse_unknown_field_message(msg, locations) {
            found.push(parsed_err);
        }
    }
    found
}

fn parse_error_locations(value: Option<&serde_json::Value>) -> Vec<(usize, usize)> {
    let Some(arr) = value.and_then(serde_json::Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|loc| {
            let line = usize::try_from(loc.get("line")?.as_u64()?).ok()?;
            let col = usize::try_from(loc.get("column")?.as_u64()?).ok()?;
            Some((line, col))
        })
        .collect()
}

fn parse_unknown_field_message(
    msg: &str,
    locations: Vec<(usize, usize)>,
) -> Option<RemoteUnknownField> {
    // async-graphql: `Unknown field "<field>" on type "<Type>".`
    // graphql-js:    `Cannot query field "<field>" on type "<Type>".`
    for prefix in ["Unknown field \"", "Cannot query field \""] {
        if let Some(rest) = msg.strip_prefix(prefix)
            && let Some((field, after_field)) = rest.split_once("\" on type \"")
            && let Some((type_name, _)) = after_field.split_once('"')
            && !field.is_empty()
            && !type_name.is_empty()
        {
            return Some(RemoteUnknownField::Output {
                type_name: type_name.to_string(),
                field: field.to_string(),
                locations,
            });
        }
    }

    // async-graphql input objects:
    //   `Invalid value for argument "input", unknown field "<field>" of type "<InputType>"`
    // graphql-js input objects:
    //   `Field "<field>" is not defined by type "<InputType>".`
    let lower = msg.to_ascii_lowercase();
    if let Some(idx) = lower.find("unknown field \"") {
        let rest = &msg[idx + "unknown field \"".len()..];
        if let Some((field, after_field)) = rest.split_once("\" of type \"")
            && let Some((type_name, _)) = after_field.split_once('"')
            && !field.is_empty()
            && !type_name.is_empty()
        {
            return Some(RemoteUnknownField::Input {
                type_name: type_name.to_string(),
                field: field.to_string(),
            });
        }
    }
    if let Some(rest) = msg.strip_prefix("Field \"")
        && let Some((field, after_field)) = rest.split_once("\" is not defined by type \"")
        && let Some((type_name, _)) = after_field.split_once('"')
        && !field.is_empty()
        && !type_name.is_empty()
    {
        return Some(RemoteUnknownField::Input {
            type_name: type_name.to_string(),
            field: field.to_string(),
        });
    }

    None
}

/// Strip fields listed in `denylist` (and any exact `(field_name, line, col)` location hints)
/// from a `POST /api/graphql` JSON request body.
///
/// Returns `Some(rewritten_json_bytes)` when at least one field was removed without emptying the
/// selected root operation; returns `None` when nothing changed or stripping would empty the root.
#[must_use]
pub fn strip_denied_fields_from_body(
    body: &[u8],
    denylist: &RemoteFieldDenylist,
    location_hints: &[(String, usize, usize)],
) -> Option<Vec<u8>> {
    strip_denied_fields_from_body_with_catalog(body, denylist, location_hints, local_catalog())
}

fn strip_denied_fields_from_body_with_catalog(
    body: &[u8],
    denylist: &RemoteFieldDenylist,
    location_hints: &[(String, usize, usize)],
    catalog: &SchemaCatalog,
) -> Option<Vec<u8>> {
    if denylist.is_empty() && location_hints.is_empty() {
        return None;
    }
    let mut payload: serde_json::Value = serde_json::from_slice(body).ok()?;
    let obj = payload.as_object_mut()?;
    let query = obj.get("query")?.as_str()?.to_string();
    let operation_name = obj
        .get("operationName")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);

    let mut doc = parse_query(&query).ok()?;
    let mut vars_changed = false;
    let mut doc_changed = false;

    // 1. Strip denied InputObject fields from JSON `variables`.
    if !denylist.input_fields.is_empty()
        && let Some(vars_map) = obj
            .get_mut("variables")
            .and_then(serde_json::Value::as_object_mut)
    {
        vars_changed = prune_json_variables_for_denylist(
            &doc,
            operation_name.as_deref(),
            vars_map,
            catalog,
            &denylist.input_fields,
        );
    }

    // 2. Strip denied output & inline input fields from fragments.
    let mut empty_fragments: HashSet<String> = HashSet::new();
    for (frag_name, frag) in &mut doc.fragments {
        let on_type = frag.node.type_condition.node.on.node.as_str();
        prune_selection_set_for_denylist(
            &mut frag.node.selection_set.node,
            Some(on_type),
            catalog,
            denylist,
            location_hints,
            &empty_fragments,
            &mut doc_changed,
        );
        if frag.node.selection_set.node.items.is_empty() {
            empty_fragments.insert(frag_name.to_string());
        }
    }

    propagate_empty_fragments(&mut doc.fragments, &mut empty_fragments, &mut doc_changed);

    // 3. Strip denied fields from operations; abort if a selected root operation becomes empty.
    let target_op = operation_name.as_deref();
    match &mut doc.operations {
        ast::DocumentOperations::Single(op) => {
            if !denylist.input_fields.is_empty() {
                prune_var_defaults_for_denylist(
                    &mut op.node.variable_definitions,
                    catalog,
                    &denylist.input_fields,
                    &mut doc_changed,
                );
            }
            let root_type = catalog.root_type(op.node.ty);
            prune_selection_set_for_denylist(
                &mut op.node.selection_set.node,
                root_type,
                catalog,
                denylist,
                location_hints,
                &empty_fragments,
                &mut doc_changed,
            );
            if op.node.selection_set.node.items.is_empty() {
                return None;
            }
        }
        ast::DocumentOperations::Multiple(ops) => {
            let mut emptied_unselected = Vec::new();
            for (name, op) in ops.iter_mut() {
                let is_selected = target_op.is_none_or(|t| t == name.as_str());
                if !denylist.input_fields.is_empty() {
                    prune_var_defaults_for_denylist(
                        &mut op.node.variable_definitions,
                        catalog,
                        &denylist.input_fields,
                        &mut doc_changed,
                    );
                }
                let root_type = catalog.root_type(op.node.ty);
                prune_selection_set_for_denylist(
                    &mut op.node.selection_set.node,
                    root_type,
                    catalog,
                    denylist,
                    location_hints,
                    &empty_fragments,
                    &mut doc_changed,
                );
                if op.node.selection_set.node.items.is_empty() {
                    if is_selected {
                        return None;
                    }
                    emptied_unselected.push(name.clone());
                }
            }
            for name in emptied_unselected {
                ops.remove(&name);
                doc_changed = true;
            }
        }
    }

    if !doc_changed && !vars_changed {
        return None;
    }

    if doc_changed {
        finalize_pruned_document(&mut doc, &empty_fragments);
        obj.insert(
            String::from("query"),
            serde_json::Value::String(print_document(&doc)),
        );
    }

    serde_json::to_vec(&payload).ok()
}

fn prune_selection_set_for_denylist(
    set: &mut ast::SelectionSet,
    parent_type: Option<&str>,
    catalog: &SchemaCatalog,
    denylist: &RemoteFieldDenylist,
    location_hints: &[(String, usize, usize)],
    empty_fragments: &HashSet<String>,
    changed: &mut bool,
) {
    let type_fields = parent_type.and_then(|t| catalog.objects.get(t));
    let denied_on_parent = parent_type.and_then(|t| denylist.output_fields.get(t));

    let mut kept = Vec::with_capacity(set.items.len());
    for mut item in std::mem::take(&mut set.items) {
        match &mut item.node {
            ast::Selection::Field(field) => {
                let name = field.node.name.node.as_str();
                let denied_by_type = denied_on_parent.is_some_and(|set| set.contains(name));
                // Match against either the field span start or the field name span start,
                // because aliased fields (`a: bad`) may report either position.
                let denied_by_loc = location_hints.iter().any(|(hint_name, line, col)| {
                    hint_name == name
                        && ((field.pos.line == *line && field.pos.column == *col)
                            || (field.node.name.pos.line == *line
                                && field.node.name.pos.column == *col))
                });
                if denied_by_type || denied_by_loc {
                    *changed = true;
                    continue;
                }

                let field_info = type_fields.and_then(|m| m.get(name));
                if !denylist.input_fields.is_empty()
                    && let Some(info) = field_info
                {
                    for (arg_name, arg_val) in &mut field.node.arguments {
                        if let Some(arg_shape) = info.args.get(arg_name.node.as_str())
                            && prune_ast_value_for_denylist(
                                &mut arg_val.node,
                                arg_shape,
                                catalog,
                                &denylist.input_fields,
                            )
                        {
                            *changed = true;
                        }
                    }
                }

                let had_sub = !field.node.selection_set.node.items.is_empty();
                if had_sub {
                    let child_type = field_info.map(|i| i.return_type.as_str());
                    prune_selection_set_for_denylist(
                        &mut field.node.selection_set.node,
                        child_type,
                        catalog,
                        denylist,
                        location_hints,
                        empty_fragments,
                        changed,
                    );
                    if field.node.selection_set.node.items.is_empty() {
                        *changed = true;
                        continue;
                    }
                }
                kept.push(item);
            }
            ast::Selection::FragmentSpread(spread) => {
                if empty_fragments.contains(spread.node.fragment_name.node.as_str()) {
                    *changed = true;
                    continue;
                }
                kept.push(item);
            }
            ast::Selection::InlineFragment(inline) => {
                let target_type = inline
                    .node
                    .type_condition
                    .as_ref()
                    .map(|tc| tc.node.on.node.as_str())
                    .or(parent_type);
                prune_selection_set_for_denylist(
                    &mut inline.node.selection_set.node,
                    target_type,
                    catalog,
                    denylist,
                    location_hints,
                    empty_fragments,
                    changed,
                );
                if inline.node.selection_set.node.items.is_empty() {
                    *changed = true;
                    continue;
                }
                kept.push(item);
            }
        }
    }
    set.items = kept;
}

fn prune_var_defaults_for_denylist(
    var_defs: &mut [async_graphql::Positioned<ast::VariableDefinition>],
    catalog: &SchemaCatalog,
    denied_inputs: &HashMap<String, HashSet<String>>,
    changed: &mut bool,
) {
    for var_def in var_defs {
        let Some(default_val) = var_def.node.default_value.as_mut() else {
            continue;
        };
        let shape = InputTypeShape::from_ast(&var_def.node.var_type.node.base);
        if prune_const_value_for_denylist(&mut default_val.node, &shape, catalog, denied_inputs) {
            *changed = true;
        }
    }
}

fn prune_json_value_for_denylist(
    value: &mut serde_json::Value,
    shape: &InputTypeShape,
    catalog: &SchemaCatalog,
    denied_inputs: &HashMap<String, HashSet<String>>,
) -> bool {
    match shape {
        InputTypeShape::List(inner) => match value {
            serde_json::Value::Array(items) => {
                let mut changed = false;
                for item in items {
                    if prune_json_value_for_denylist(item, inner, catalog, denied_inputs) {
                        changed = true;
                    }
                }
                changed
            }
            other => prune_json_value_for_denylist(other, inner, catalog, denied_inputs),
        },
        InputTypeShape::Named(type_name) => {
            let serde_json::Value::Object(map) = value else {
                return false;
            };
            let mut changed = false;
            if let Some(denied) = denied_inputs.get(type_name.as_str()) {
                let before = map.len();
                map.retain(|k, _| !denied.contains(k.as_str()));
                if map.len() != before {
                    changed = true;
                }
            }
            if let Some(fields) = catalog.inputs.get(type_name.as_str()) {
                for (k, v) in map.iter_mut() {
                    if let Some(field_shape) = fields.get(k.as_str())
                        && prune_json_value_for_denylist(v, field_shape, catalog, denied_inputs)
                    {
                        changed = true;
                    }
                }
            }
            changed
        }
    }
}

fn prune_const_value_for_denylist(
    value: &mut GqlValue,
    shape: &InputTypeShape,
    catalog: &SchemaCatalog,
    denied_inputs: &HashMap<String, HashSet<String>>,
) -> bool {
    match shape {
        InputTypeShape::List(inner) => match value {
            GqlValue::List(items) => {
                let mut changed = false;
                for item in items {
                    if prune_const_value_for_denylist(item, inner, catalog, denied_inputs) {
                        changed = true;
                    }
                }
                changed
            }
            other => prune_const_value_for_denylist(other, inner, catalog, denied_inputs),
        },
        InputTypeShape::Named(type_name) => {
            let GqlValue::Object(map) = value else {
                return false;
            };
            let mut changed = false;
            if let Some(denied) = denied_inputs.get(type_name.as_str()) {
                let before = map.len();
                map.retain(|k, _| !denied.contains(k.as_str()));
                if map.len() != before {
                    changed = true;
                }
            }
            if let Some(fields) = catalog.inputs.get(type_name.as_str()) {
                for (k, v) in map.iter_mut() {
                    if let Some(field_shape) = fields.get(k.as_str())
                        && prune_const_value_for_denylist(v, field_shape, catalog, denied_inputs)
                    {
                        changed = true;
                    }
                }
            }
            changed
        }
    }
}

fn prune_ast_value_for_denylist(
    value: &mut AstValue,
    shape: &InputTypeShape,
    catalog: &SchemaCatalog,
    denied_inputs: &HashMap<String, HashSet<String>>,
) -> bool {
    match shape {
        InputTypeShape::List(inner) => match value {
            AstValue::List(items) => {
                let mut changed = false;
                for item in items {
                    if prune_ast_value_for_denylist(item, inner, catalog, denied_inputs) {
                        changed = true;
                    }
                }
                changed
            }
            other => prune_ast_value_for_denylist(other, inner, catalog, denied_inputs),
        },
        InputTypeShape::Named(type_name) => {
            let AstValue::Object(map) = value else {
                return false;
            };
            let mut changed = false;
            if let Some(denied) = denied_inputs.get(type_name.as_str()) {
                let before = map.len();
                map.retain(|k, _| !denied.contains(k.as_str()));
                if map.len() != before {
                    changed = true;
                }
            }
            if let Some(fields) = catalog.inputs.get(type_name.as_str()) {
                for (k, v) in map.iter_mut() {
                    if let Some(field_shape) = fields.get(k.as_str())
                        && prune_ast_value_for_denylist(v, field_shape, catalog, denied_inputs)
                    {
                        changed = true;
                    }
                }
            }
            changed
        }
    }
}

// MARK: Shared AST cleanup (unused fragments & variables)

fn prune_json_variables_for_denylist(
    doc: &ast::ExecutableDocument,
    operation_name: Option<&str>,
    vars_map: &mut serde_json::Map<String, serde_json::Value>,
    catalog: &SchemaCatalog,
    denied_inputs: &HashMap<String, HashSet<String>>,
) -> bool {
    let mut changed = false;
    for (op_name, op) in doc.operations.iter() {
        if let (Some(name), Some(target)) = (op_name, operation_name)
            && name.as_str() != target
        {
            continue;
        }
        for var_def in &op.node.variable_definitions {
            let shape = InputTypeShape::from_ast(&var_def.node.var_type.node.base);
            if let Some(val) = vars_map.get_mut(var_def.node.name.node.as_str())
                && prune_json_value_for_denylist(val, &shape, catalog, denied_inputs)
            {
                changed = true;
            }
        }
    }
    changed
}

fn propagate_empty_fragments(
    fragments: &mut HashMap<
        async_graphql::Name,
        async_graphql::Positioned<ast::FragmentDefinition>,
    >,
    empty_fragments: &mut HashSet<String>,
    doc_changed: &mut bool,
) {
    loop {
        let before = empty_fragments.len();
        for (frag_name, frag) in fragments.iter_mut() {
            if empty_fragments.contains(frag_name.as_str()) {
                continue;
            }
            if drop_empty_fragment_spreads(&mut frag.node.selection_set.node, empty_fragments) {
                *doc_changed = true;
            }
            if frag.node.selection_set.node.items.is_empty() {
                empty_fragments.insert(frag_name.to_string());
            }
        }
        if empty_fragments.len() == before {
            break;
        }
    }
}

fn drop_empty_fragment_spreads(
    set: &mut ast::SelectionSet,
    empty_fragments: &HashSet<String>,
) -> bool {
    let mut changed = false;
    let mut kept = Vec::with_capacity(set.items.len());
    for mut item in std::mem::take(&mut set.items) {
        match &mut item.node {
            ast::Selection::FragmentSpread(spread) => {
                if empty_fragments.contains(spread.node.fragment_name.node.as_str()) {
                    changed = true;
                    continue;
                }
                kept.push(item);
            }
            ast::Selection::Field(field) => {
                let had_sub = !field.node.selection_set.node.items.is_empty();
                if had_sub {
                    if drop_empty_fragment_spreads(
                        &mut field.node.selection_set.node,
                        empty_fragments,
                    ) {
                        changed = true;
                    }
                    if field.node.selection_set.node.items.is_empty() {
                        changed = true;
                        continue;
                    }
                }
                kept.push(item);
            }
            ast::Selection::InlineFragment(inline) => {
                if drop_empty_fragment_spreads(&mut inline.node.selection_set.node, empty_fragments)
                {
                    changed = true;
                }
                if inline.node.selection_set.node.items.is_empty() {
                    changed = true;
                    continue;
                }
                kept.push(item);
            }
        }
    }
    set.items = kept;
    changed
}

fn finalize_pruned_document(doc: &mut ast::ExecutableDocument, empty_fragments: &HashSet<String>) {
    doc.fragments
        .retain(|name, _| !empty_fragments.contains(name.as_str()));

    // Keep only fragments transitively reachable from remaining operations (`NoUnusedFragments`).
    let mut reachable: HashSet<String> = HashSet::new();
    for (_, op) in doc.operations.iter() {
        collect_reachable_fragments(&op.node.selection_set.node, &doc.fragments, &mut reachable);
    }
    doc.fragments
        .retain(|name, _| reachable.contains(name.as_str()));

    // Drop variable definitions no longer referenced after pruning (`NoUnusedVariables`).
    let fragments = &doc.fragments;
    match &mut doc.operations {
        ast::DocumentOperations::Single(op) => {
            prune_unused_variables(&mut op.node, fragments);
        }
        ast::DocumentOperations::Multiple(ops) => {
            for op in ops.values_mut() {
                prune_unused_variables(&mut op.node, fragments);
            }
        }
    }
}

fn collect_reachable_fragments(
    set: &ast::SelectionSet,
    fragments: &HashMap<async_graphql::Name, async_graphql::Positioned<ast::FragmentDefinition>>,
    visited: &mut HashSet<String>,
) {
    for item in &set.items {
        match &item.node {
            ast::Selection::Field(field) => {
                collect_reachable_fragments(&field.node.selection_set.node, fragments, visited);
            }
            ast::Selection::InlineFragment(inline) => {
                collect_reachable_fragments(&inline.node.selection_set.node, fragments, visited);
            }
            ast::Selection::FragmentSpread(spread) => {
                let name = spread.node.fragment_name.node.as_str();
                if visited.insert(name.to_string())
                    && let Some(frag) = fragments.get(name)
                {
                    collect_reachable_fragments(&frag.node.selection_set.node, fragments, visited);
                }
            }
        }
    }
}

fn prune_unused_variables(
    op: &mut ast::OperationDefinition,
    fragments: &HashMap<async_graphql::Name, async_graphql::Positioned<ast::FragmentDefinition>>,
) {
    if op.variable_definitions.is_empty() {
        return;
    }
    let mut used_vars = HashSet::new();
    let mut visited_frags = HashSet::new();
    collect_vars_in_directives(&op.directives, &mut used_vars);
    collect_vars_in_selection_set(
        &op.selection_set.node,
        fragments,
        &mut visited_frags,
        &mut used_vars,
    );
    op.variable_definitions
        .retain(|def| used_vars.contains(def.node.name.node.as_str()));
}

fn collect_vars_in_selection_set(
    set: &ast::SelectionSet,
    fragments: &HashMap<async_graphql::Name, async_graphql::Positioned<ast::FragmentDefinition>>,
    visited_frags: &mut HashSet<String>,
    used: &mut HashSet<String>,
) {
    for item in &set.items {
        match &item.node {
            ast::Selection::Field(field) => {
                for (_, val) in &field.node.arguments {
                    collect_vars_in_value(&val.node, used);
                }
                collect_vars_in_directives(&field.node.directives, used);
                collect_vars_in_selection_set(
                    &field.node.selection_set.node,
                    fragments,
                    visited_frags,
                    used,
                );
            }
            ast::Selection::FragmentSpread(spread) => {
                collect_vars_in_directives(&spread.node.directives, used);
                let name = spread.node.fragment_name.node.as_str();
                if visited_frags.insert(name.to_string())
                    && let Some(frag) = fragments.get(name)
                {
                    collect_vars_in_directives(&frag.node.directives, used);
                    collect_vars_in_selection_set(
                        &frag.node.selection_set.node,
                        fragments,
                        visited_frags,
                        used,
                    );
                }
            }
            ast::Selection::InlineFragment(inline) => {
                collect_vars_in_directives(&inline.node.directives, used);
                collect_vars_in_selection_set(
                    &inline.node.selection_set.node,
                    fragments,
                    visited_frags,
                    used,
                );
            }
        }
    }
}

fn collect_vars_in_directives(
    directives: &[async_graphql::Positioned<ast::Directive>],
    used: &mut HashSet<String>,
) {
    for dir in directives {
        for (_, val) in &dir.node.arguments {
            collect_vars_in_value(&val.node, used);
        }
    }
}

fn collect_vars_in_value(value: &AstValue, used: &mut HashSet<String>) {
    match value {
        AstValue::Variable(name) => {
            used.insert(name.to_string());
        }
        AstValue::List(items) => {
            for item in items {
                collect_vars_in_value(item, used);
            }
        }
        AstValue::Object(map) => {
            for v in map.values() {
                collect_vars_in_value(v, used);
            }
        }
        _ => {}
    }
}

// MARK: Deterministic GraphQL AST printer

fn print_document(doc: &ast::ExecutableDocument) -> String {
    let mut out = String::new();

    match &doc.operations {
        ast::DocumentOperations::Single(op) => {
            print_operation(&mut out, None, &op.node);
        }
        ast::DocumentOperations::Multiple(ops) => {
            let mut names: Vec<_> = ops.keys().collect();
            names.sort_unstable();
            for (idx, name) in names.into_iter().enumerate() {
                if idx > 0 {
                    out.push('\n');
                }
                if let Some(op) = ops.get(name) {
                    print_operation(&mut out, Some(name.as_str()), &op.node);
                }
            }
        }
    }

    let mut frag_names: Vec<_> = doc.fragments.keys().collect();
    frag_names.sort_unstable();
    for name in frag_names {
        if let Some(frag) = doc.fragments.get(name) {
            if !out.is_empty() {
                out.push('\n');
            }
            let _ = write!(
                out,
                "fragment {} on {}",
                name.as_str(),
                frag.node.type_condition.node.on.node.as_str()
            );
            print_directives(&mut out, &frag.node.directives);
            out.push(' ');
            print_selection_set(&mut out, &frag.node.selection_set.node, 0);
            out.push('\n');
        }
    }

    out
}

fn print_operation(out: &mut String, name: Option<&str>, op: &ast::OperationDefinition) {
    let _ = write!(out, "{}", op.ty);
    if let Some(name) = name {
        let _ = write!(out, " {name}");
    }
    if !op.variable_definitions.is_empty() {
        out.push('(');
        for (i, var) in op.variable_definitions.iter().enumerate() {
            if i > 0 {
                out.push_str(", ");
            }
            let _ = write!(out, "${}: {}", var.node.name.node, var.node.var_type.node);
            if let Some(default_val) = &var.node.default_value {
                let _ = write!(out, " = {}", default_val.node);
            }
            print_directives(out, &var.node.directives);
        }
        out.push(')');
    }
    print_directives(out, &op.directives);
    out.push(' ');
    print_selection_set(out, &op.selection_set.node, 0);
    out.push('\n');
}

fn print_directives(out: &mut String, directives: &[async_graphql::Positioned<ast::Directive>]) {
    for dir in directives {
        let _ = write!(out, " @{}", dir.node.name.node);
        print_arguments(out, &dir.node.arguments);
    }
}

fn print_arguments(
    out: &mut String,
    args: &[(
        async_graphql::Positioned<async_graphql::Name>,
        async_graphql::Positioned<AstValue>,
    )],
) {
    if args.is_empty() {
        return;
    }
    out.push('(');
    for (i, (name, val)) in args.iter().enumerate() {
        if i > 0 {
            out.push_str(", ");
        }
        let _ = write!(out, "{}: {}", name.node, val.node);
    }
    out.push(')');
}

fn print_selection_set(out: &mut String, set: &ast::SelectionSet, indent: usize) {
    out.push_str("{\n");
    let inner_indent = indent + 2;
    for item in &set.items {
        for _ in 0..inner_indent {
            out.push(' ');
        }
        match &item.node {
            ast::Selection::Field(field) => {
                if let Some(alias) = &field.node.alias {
                    let _ = write!(out, "{}: ", alias.node);
                }
                out.push_str(field.node.name.node.as_str());
                print_arguments(out, &field.node.arguments);
                print_directives(out, &field.node.directives);
                if !field.node.selection_set.node.items.is_empty() {
                    out.push(' ');
                    print_selection_set(out, &field.node.selection_set.node, inner_indent);
                }
            }
            ast::Selection::FragmentSpread(spread) => {
                let _ = write!(out, "...{}", spread.node.fragment_name.node);
                print_directives(out, &spread.node.directives);
            }
            ast::Selection::InlineFragment(inline) => {
                out.push_str("...");
                if let Some(tc) = &inline.node.type_condition {
                    let _ = write!(out, " on {}", tc.node.on.node);
                }
                print_directives(out, &inline.node.directives);
                out.push(' ');
                print_selection_set(out, &inline.node.selection_set.node, inner_indent);
            }
        }
        out.push('\n');
    }
    for _ in 0..indent {
        out.push(' ');
    }
    out.push('}');
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graphql::{execute_get_query, execute_http, test_support::test_schema};

    #[tokio::test]
    async fn server_ignores_unknown_selection_fields_on_queries_and_fragments() {
        let (_dir, schema) = test_schema();
        let body = serde_json::json!({
            "query": "
                fragment HealthParts on Health {
                    ok
                    service
                    futureMetric
                }
                query Check($showFuture: Boolean!) {
                    health {
                        ...HealthParts
                        anotherFutureField @include(if: $showFuture)
                    }
                }
            ",
            "variables": { "showFuture": true }
        });
        let resp = execute_http(&schema, &serde_json::to_vec(&body).unwrap(), None).await;
        assert_eq!(resp.status, 200);
        let parsed: serde_json::Value = serde_json::from_str(&resp.body).unwrap();
        assert!(
            parsed.get("errors").is_none(),
            "unknown selection fields must not fail the query: {}",
            resp.body
        );
        assert_eq!(parsed["data"]["health"]["ok"], true);
        assert_eq!(parsed["data"]["health"]["service"], "adi-app-test");
    }

    #[tokio::test]
    async fn server_ignores_unknown_fields_on_get_queries() {
        let (_dir, schema) = test_schema();
        let resp = execute_get_query(
            &schema,
            "query { health { ok nonexistentField } }",
            None,
            None,
            None,
        )
        .await;
        assert_eq!(resp.status, 200);
        let parsed: serde_json::Value = serde_json::from_str(&resp.body).unwrap();
        assert!(parsed.get("errors").is_none(), "{}", resp.body);
        assert_eq!(parsed["data"]["health"]["ok"], true);
    }

    #[tokio::test]
    async fn server_ignores_unknown_fields_on_mutation_selection_and_input_object() {
        let (_dir, schema) = test_schema();
        let body = serde_json::json!({
            "query": "
                mutation MakeTask($input: CreateTaskInput!) {
                    createTask(input: $input) {
                        id
                        title
                        futureTaskField
                    }
                }
            ",
            "variables": {
                "input": {
                    "title": "Survive extra fields",
                    "futureInputFlag": true
                }
            }
        });
        let resp = execute_http(&schema, &serde_json::to_vec(&body).unwrap(), None).await;
        assert_eq!(resp.status, 200);
        let parsed: serde_json::Value = serde_json::from_str(&resp.body).unwrap();
        assert!(
            parsed.get("errors").is_none(),
            "extra fields on mutation must not fail it: {}",
            resp.body
        );
        let tasks = parsed["data"]["createTask"].as_array().unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0]["title"], "Survive extra fields");
    }

    #[tokio::test]
    async fn server_ignores_unknown_inline_input_object_fields() {
        let (_dir, schema) = test_schema();
        let body = serde_json::json!({
            "query": r#"
                mutation {
                    createTask(input: { title: "Inline extra", futurePriority: 99 }) {
                        id
                        title
                    }
                }
            "#
        });
        let resp = execute_http(&schema, &serde_json::to_vec(&body).unwrap(), None).await;
        assert_eq!(resp.status, 200);
        let parsed: serde_json::Value = serde_json::from_str(&resp.body).unwrap();
        assert!(parsed.get("errors").is_none(), "{}", resp.body);
        assert_eq!(parsed["data"]["createTask"][0]["title"], "Inline extra");
    }

    #[tokio::test]
    async fn server_still_rejects_completely_unknown_root_operation() {
        let (_dir, schema) = test_schema();
        let body = serde_json::json!({
            "query": "mutation { brandNewMutation { id } }"
        });
        let resp = execute_http(&schema, &serde_json::to_vec(&body).unwrap(), None).await;
        assert_eq!(resp.status, 200);
        let parsed: serde_json::Value = serde_json::from_str(&resp.body).unwrap();
        let errors = parsed["errors"].as_array().unwrap();
        assert!(
            errors[0]["message"]
                .as_str()
                .unwrap()
                .contains("Unknown field \"brandNewMutation\""),
            "{}",
            resp.body
        );
    }

    #[test]
    fn extract_remote_unknown_fields_parses_output_and_input_errors_only_when_data_is_null() {
        let output_err = r#"{
            "data": null,
            "errors": [
                { "message": "Unknown field \"reactions\" on type \"Message\".", "locations": [{"line": 13, "column": 3}] },
                { "message": "Unknown field \"runningAgents\" on type \"TaskConversationCount\".", "locations": [{"line": 4, "column": 5}] }
            ]
        }"#;
        let parsed = extract_remote_unknown_fields(output_err);
        assert_eq!(
            parsed,
            vec![
                RemoteUnknownField::Output {
                    type_name: "Message".into(),
                    field: "reactions".into(),
                    locations: vec![(13, 3)],
                },
                RemoteUnknownField::Output {
                    type_name: "TaskConversationCount".into(),
                    field: "runningAgents".into(),
                    locations: vec![(4, 5)],
                },
            ]
        );

        let input_err = r#"{
            "data": null,
            "errors": [
                { "message": "Invalid value for argument \"input\", unknown field \"extraFlag\" of type \"SendMessageInput\"", "locations": [{"line": 1, "column": 22}] }
            ]
        }"#;
        assert_eq!(
            extract_remote_unknown_fields(input_err),
            vec![RemoteUnknownField::Input {
                type_name: "SendMessageInput".into(),
                field: "extraFlag".into(),
            }]
        );

        // Non-null `data` means the operation executed — never treat it as a retryable validation failure.
        let executed = r#"{
            "data": { "health": { "ok": true } },
            "errors": [{ "message": "Unknown field \"reactions\" on type \"Message\"." }]
        }"#;
        assert!(extract_remote_unknown_fields(executed).is_empty());
    }

    #[test]
    fn strip_denied_fields_rewrites_answer_question_without_reactions() {
        let body = serde_json::json!({
            "query": "
                fragment MessageFields on Message {
                    role
                    text
                    reactions
                }
                fragment ConversationFields on Conversation {
                    id
                    messages {
                        ...MessageFields
                    }
                }
                mutation AnswerQuestion($agent: String!, $runId: String!, $ask: String!, $replies: [String!]!) {
                    answerQuestion(agent: $agent, runId: $runId, ask: $ask, replies: $replies) {
                        ...ConversationFields
                    }
                }
            ",
            "variables": {
                "agent": "solver",
                "runId": "r-1",
                "ask": "a-1",
                "replies": ["yes"]
            }
        });
        let mut denylist = RemoteFieldDenylist::default();
        denylist.insert(&RemoteUnknownField::Output {
            type_name: "Message".into(),
            field: "reactions".into(),
            locations: vec![],
        });
        let rewritten =
            strip_denied_fields_from_body(&serde_json::to_vec(&body).unwrap(), &denylist, &[])
                .expect("should strip reactions");
        let parsed: serde_json::Value = serde_json::from_slice(&rewritten).unwrap();
        let query = parsed["query"].as_str().unwrap();
        assert!(!query.contains("reactions"), "{query}");
        assert!(query.contains("answerQuestion"), "{query}");
        assert!(query.contains("role"), "{query}");
        assert!(query.contains("text"), "{query}");
        // Rewritten query must still parse cleanly as valid GraphQL.
        assert!(parse_query(query).is_ok(), "{query}");
    }

    #[test]
    fn strip_denied_fields_returns_none_when_root_operation_would_be_emptied() {
        let body = serde_json::json!({
            "query": "mutation { brandNewMutation { id } }"
        });
        let mut denylist = RemoteFieldDenylist::default();
        denylist.insert(&RemoteUnknownField::Output {
            type_name: "MutationRoot".into(),
            field: "brandNewMutation".into(),
            locations: vec![],
        });
        assert!(
            strip_denied_fields_from_body(&serde_json::to_vec(&body).unwrap(), &denylist, &[])
                .is_none()
        );
    }

    #[test]
    fn strip_denied_fields_handles_input_object_variables_and_location_hints() {
        let body = serde_json::json!({
            "query": "query ($input: ConversationViewInput!) {\n  conversation(input: $input) {\n    id\n    unknownNotInLocalSchema\n  }\n}",
            "variables": {
                "input": {
                    "agent": "solver",
                    "runId": "r-1",
                    "futureFlag": true
                }
            }
        });
        let mut denylist = RemoteFieldDenylist::default();
        denylist.insert(&RemoteUnknownField::Input {
            type_name: "ConversationViewInput".into(),
            field: "futureFlag".into(),
        });
        let hints = vec![(String::from("unknownNotInLocalSchema"), 4, 5)];
        let rewritten =
            strip_denied_fields_from_body(&serde_json::to_vec(&body).unwrap(), &denylist, &hints)
                .expect("should strip both input field and location-matched field");
        let parsed: serde_json::Value = serde_json::from_slice(&rewritten).unwrap();
        assert!(parsed["variables"]["input"].get("futureFlag").is_none());
        assert_eq!(parsed["variables"]["input"]["agent"], "solver");
        let query = parsed["query"].as_str().unwrap();
        assert!(!query.contains("unknownNotInLocalSchema"), "{query}");
        assert!(query.contains("id"), "{query}");
    }
}
