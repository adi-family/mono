import { settingsRequest } from "./settings-api";

/*
 * Ports manager (`/api/ports*`): the static port lease registry, reserve/release mutations,
 * and the live OS listening-port scan with optional per-process resource usage.
 */

export type PortRange = {
  start: number;
  end: number;
};

export type PortLease = {
  service: string;
  key: string;
  port: number;
};

export type PortsState = {
  range: PortRange;
  reserved: PortRange[];
  leases: PortLease[];
};

export type ProcessUsage = {
  pid: number;
  cpu_percent: number;
  memory_bytes: number;
  processes: number;
  uptime_secs: number;
};

export type UsedPort = {
  port: number;
  process: string | null;
  pid: number | null;
  usage?: ProcessUsage | null;
};

export type UsedPorts = {
  ports: UsedPort[];
};

export type LeaseRef = {
  service: string;
  key: string;
};

export type ReserveResponse = {
  service: string;
  key: string;
  port: number;
};

export type ReleaseResponse = {
  service: string;
  key: string;
  freed: number | null;
};

export type AnnotatedUsedPort = UsedPort & {
  lease: PortLease | null;
  isAdiManaged: boolean;
};

export const portsKey = (source?: string) => ["settings-ports", source ?? ""] as const;
export const usedPortsKey = (source?: string) => ["settings-ports-used", source ?? ""] as const;

export const loadPorts =
  (source?: string) =>
  ({ signal }: { signal?: AbortSignal } = {}): Promise<PortsState> =>
    settingsRequest<PortsState>(source, "/ports", undefined, signal);

export const loadUsedPorts =
  (source?: string) =>
  ({ signal }: { signal?: AbortSignal } = {}): Promise<UsedPorts> =>
    settingsRequest<UsedPorts>(source, "/ports/used", undefined, signal);

export function reservePort(ref: LeaseRef, source?: string): Promise<ReserveResponse> {
  return settingsRequest<ReserveResponse>(source, "/ports/reserve", {
    service: ref.service.trim(),
    key: ref.key.trim(),
  });
}

export function releasePort(ref: LeaseRef, source?: string): Promise<ReleaseResponse> {
  return settingsRequest<ReleaseResponse>(source, "/ports/release", {
    service: ref.service.trim(),
    key: ref.key.trim(),
  });
}

/** A port is ADI-managed when bound by a registry lease or owned by an `adi*` process. */
export function isAdiManagedPort(port: UsedPort, lease: PortLease | null): boolean {
  if (lease !== null) return true;
  return Boolean(port.process && port.process.startsWith("adi"));
}

/** Join scanned listening ports with static leases by port number, sorted ascending by port. */
export function annotateUsedPorts(
  used: readonly UsedPort[],
  leases: readonly PortLease[],
): AnnotatedUsedPort[] {
  const byPort = new Map<number, PortLease>();
  for (const lease of leases) {
    if (!byPort.has(lease.port)) byPort.set(lease.port, lease);
  }
  return [...used]
    .sort((a, b) => a.port - b.port)
    .map((entry) => {
      const lease = byPort.get(entry.port) ?? null;
      return {
        ...entry,
        lease,
        isAdiManaged: isAdiManagedPort(entry, lease),
      };
    });
}

export function filterUsedPorts(
  rows: readonly AnnotatedUsedPort[],
  options: { managedOnly?: boolean; query?: string } = {},
): AnnotatedUsedPort[] {
  const managedOnly = Boolean(options.managedOnly);
  const needle = (options.query ?? "").trim().toLowerCase();
  return rows.filter((row) => {
    if (managedOnly && !row.isAdiManaged) return false;
    if (!needle) return true;
    const owner = row.lease ? `${row.lease.service}/${row.lease.key}` : "";
    const haystack = [
      String(row.port),
      row.process ?? "",
      row.pid !== null ? String(row.pid) : "",
      owner,
    ]
      .join("\n")
      .toLowerCase();
    return haystack.includes(needle);
  });
}

export function filterLeases(leases: readonly PortLease[], query: string): PortLease[] {
  const needle = query.trim().toLowerCase();
  const sorted = [...leases].sort((a, b) => a.port - b.port);
  if (!needle) return sorted;
  return sorted.filter((lease) =>
    `${lease.service}/${lease.key}\n${lease.port}`.toLowerCase().includes(needle),
  );
}

export function formatMemoryBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
