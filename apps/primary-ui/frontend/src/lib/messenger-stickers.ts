import { formatGifPreview } from "./chat-gifs";
import { PREDEFINED_AGENT_AVATARS } from "./agent-avatars";

export interface EmojiItem {
  emoji: string;
  name: string;
  keywords: readonly string[];
  category: EmojiCategoryId;
}

export type EmojiCategoryId = "smiles" | "gestures" | "reactions" | "dev";

export interface EmojiCategory {
  id: EmojiCategoryId;
  label: string;
  icon: string;
}

export const EMOJI_CATEGORIES: readonly EmojiCategory[] = [
  { id: "smiles", label: "Smiles", icon: "😀" },
  { id: "gestures", label: "Gestures", icon: "👍" },
  { id: "reactions", label: "Reactions", icon: "🔥" },
  { id: "dev", label: "Dev & Fun", icon: "🚀" },
];

export const EMOJI_CATALOG: readonly EmojiItem[] = [
  // Smiles & faces
  { emoji: "😀", name: "Grinning", keywords: ["smile", "happy", "grin"], category: "smiles" },
  { emoji: "😄", name: "Smile", keywords: ["smile", "happy", "joy"], category: "smiles" },
  { emoji: "😁", name: "Beaming", keywords: ["grin", "happy", "cheese"], category: "smiles" },
  { emoji: "😂", name: "Joy", keywords: ["lol", "laugh", "haha", "tears"], category: "smiles" },
  { emoji: "🤣", name: "ROFL", keywords: ["rofl", "lol", "laugh", "haha"], category: "smiles" },
  { emoji: "😊", name: "Blush", keywords: ["smile", "warm", "blush"], category: "smiles" },
  { emoji: "😉", name: "Wink", keywords: ["wink", "flirt"], category: "smiles" },
  { emoji: "😍", name: "Heart Eyes", keywords: ["love", "heart", "wow"], category: "smiles" },
  { emoji: "🥰", name: "Smiling Hearts", keywords: ["love", "cute", "hearts"], category: "smiles" },
  { emoji: "😘", name: "Kiss", keywords: ["kiss", "love"], category: "smiles" },
  { emoji: "😎", name: "Cool", keywords: ["cool", "sunglasses", "boss"], category: "smiles" },
  { emoji: "🤩", name: "Star Struck", keywords: ["wow", "amazing", "star"], category: "smiles" },
  { emoji: "🥳", name: "Party Face", keywords: ["party", "celebrate", "bday"], category: "smiles" },
  { emoji: "😏", name: "Smirk", keywords: ["smirk", "sly"], category: "smiles" },
  { emoji: "😌", name: "Relieved", keywords: ["chill", "calm", "phew"], category: "smiles" },
  { emoji: "🙂", name: "Slight Smile", keywords: ["ok", "fine", "smile"], category: "smiles" },
  { emoji: "🙃", name: "Upside Down", keywords: ["sarcasm", "silly", "fine"], category: "smiles" },
  { emoji: "🫠", name: "Melting", keywords: ["melt", "awkward", "hot"], category: "smiles" },
  { emoji: "🤔", name: "Thinking", keywords: ["think", "hmm", "wonder"], category: "smiles" },
  { emoji: "🤨", name: "Raised Eyebrow", keywords: ["sus", "doubt", "hmm"], category: "smiles" },
  { emoji: "🧐", name: "Monocle", keywords: ["inspect", "review", "hmm"], category: "smiles" },
  { emoji: "😐", name: "Neutral", keywords: ["meh", "poker", "blank"], category: "smiles" },
  { emoji: "😑", name: "Expressionless", keywords: ["done", "bruh", "blank"], category: "smiles" },
  { emoji: "😶", name: "No Mouth", keywords: ["speechless", "quiet"], category: "smiles" },
  { emoji: "🙄", name: "Eye Roll", keywords: ["eyeroll", "whatever", "ugh"], category: "smiles" },
  { emoji: "😬", name: "Grimace", keywords: ["yikes", "awkward", "oof"], category: "smiles" },
  { emoji: "😮", name: "Surprised", keywords: ["wow", "oh", "gasp"], category: "smiles" },
  { emoji: "🤯", name: "Mind Blown", keywords: ["mindblown", "wow", "boom"], category: "smiles" },
  { emoji: "😳", name: "Flushed", keywords: ["shy", "oops", "whoa"], category: "smiles" },
  { emoji: "🥺", name: "Pleading", keywords: ["please", "pls", "puppy"], category: "smiles" },
  { emoji: "🥹", name: "Holding Tears", keywords: ["aww", "touched", "proud"], category: "smiles" },
  { emoji: "😅", name: "Sweat Smile", keywords: ["phew", "nervous", "haha"], category: "smiles" },
  {
    emoji: "😓",
    name: "Downcast Sweat",
    keywords: ["tired", "stress", "hard"],
    category: "smiles",
  },
  { emoji: "😢", name: "Cry", keywords: ["sad", "cry", "tear"], category: "smiles" },
  {
    emoji: "😭",
    name: "Loudly Crying",
    keywords: ["sob", "cry", "sad", "lol"],
    category: "smiles",
  },
  { emoji: "😤", name: "Huffing", keywords: ["triumph", "mad", "focus"], category: "smiles" },
  { emoji: "😠", name: "Angry", keywords: ["angry", "mad"], category: "smiles" },
  { emoji: "🤬", name: "Swearing", keywords: ["angry", "curse", "bug"], category: "smiles" },
  { emoji: "😱", name: "Scream", keywords: ["shock", "omg", "panic"], category: "smiles" },
  { emoji: "😴", name: "Sleeping", keywords: ["sleep", "zzz", "tired"], category: "smiles" },
  { emoji: "🤒", name: "Sick", keywords: ["sick", "ill"], category: "smiles" },
  { emoji: "🤮", name: "Vomiting", keywords: ["gross", "ew"], category: "smiles" },
  { emoji: "🤡", name: "Clown", keywords: ["clown", "fool", "meme"], category: "smiles" },
  { emoji: "💀", name: "Skull", keywords: ["dead", "rip", "lol"], category: "smiles" },
  { emoji: "👻", name: "Ghost", keywords: ["ghost", "spooky"], category: "smiles" },
  { emoji: "👽", name: "Alien", keywords: ["alien", "space"], category: "smiles" },
  { emoji: "🤖", name: "Robot", keywords: ["bot", "ai", "agent"], category: "smiles" },
  { emoji: "💩", name: "Poop", keywords: ["poop", "crap", "bug"], category: "smiles" },

  // Gestures & People
  {
    emoji: "👍",
    name: "Thumbs Up",
    keywords: ["yes", "ok", "good", "lgtm", "like"],
    category: "gestures",
  },
  { emoji: "👎", name: "Thumbs Down", keywords: ["no", "bad", "dislike"], category: "gestures" },
  { emoji: "👌", name: "OK Hand", keywords: ["ok", "nice", "perfect"], category: "gestures" },
  { emoji: "✌️", name: "Peace", keywords: ["peace", "victory", "v"], category: "gestures" },
  {
    emoji: "🤞",
    name: "Crossed Fingers",
    keywords: ["luck", "hope", "fingers"],
    category: "gestures",
  },
  { emoji: "🤙", name: "Call Me", keywords: ["call", "chill", "shaka"], category: "gestures" },
  { emoji: "👋", name: "Wave", keywords: ["hi", "hello", "bye", "wave"], category: "gestures" },
  {
    emoji: "👏",
    name: "Clap",
    keywords: ["clap", "bravo", "gg", "applause"],
    category: "gestures",
  },
  {
    emoji: "🙌",
    name: "Raising Hands",
    keywords: ["yay", "hooray", "celebrate"],
    category: "gestures",
  },
  {
    emoji: "🙏",
    name: "Folded Hands",
    keywords: ["please", "thanks", "pray", "pls"],
    category: "gestures",
  },
  { emoji: "🤝", name: "Handshake", keywords: ["deal", "agree", "team"], category: "gestures" },
  { emoji: "💪", name: "Flexed Biceps", keywords: ["strong", "power", "go"], category: "gestures" },
  {
    emoji: "🫡",
    name: "Salute",
    keywords: ["salute", "sir", "roger", "on it"],
    category: "gestures",
  },
  { emoji: "🫶", name: "Heart Hands", keywords: ["love", "thanks", "heart"], category: "gestures" },
  { emoji: "🤦", name: "Facepalm", keywords: ["facepalm", "doh", "oops"], category: "gestures" },
  { emoji: "🤷", name: "Shrug", keywords: ["shrug", "idk", "dunno"], category: "gestures" },
  {
    emoji: "👀",
    name: "Eyes",
    keywords: ["eyes", "look", "watching", "review"],
    category: "gestures",
  },
  { emoji: "🧠", name: "Brain", keywords: ["smart", "think", "idea"], category: "gestures" },
  { emoji: "☝️", name: "Point Up", keywords: ["actually", "note", "up"], category: "gestures" },
  { emoji: "👇", name: "Point Down", keywords: ["below", "down", "this"], category: "gestures" },
  { emoji: "👉", name: "Point Right", keywords: ["right", "look", "here"], category: "gestures" },
  { emoji: "🫶", name: "Heart Hands", keywords: ["appreciate", "love"], category: "gestures" },
  {
    emoji: "🎉",
    name: "Party Popper",
    keywords: ["party", "tada", "congrats", "ship"],
    category: "gestures",
  },
  { emoji: "🥂", name: "Cheers", keywords: ["cheers", "toast", "celebrate"], category: "gestures" },

  // Reactions & Symbols
  { emoji: "❤️", name: "Red Heart", keywords: ["heart", "love", "like"], category: "reactions" },
  {
    emoji: "🧡",
    name: "Orange Heart",
    keywords: ["heart", "orange", "adi"],
    category: "reactions",
  },
  { emoji: "💛", name: "Yellow Heart", keywords: ["heart", "yellow"], category: "reactions" },
  { emoji: "💚", name: "Green Heart", keywords: ["heart", "green"], category: "reactions" },
  { emoji: "💙", name: "Blue Heart", keywords: ["heart", "blue"], category: "reactions" },
  { emoji: "💜", name: "Purple Heart", keywords: ["heart", "purple"], category: "reactions" },
  { emoji: "🖤", name: "Black Heart", keywords: ["heart", "black"], category: "reactions" },
  {
    emoji: "💔",
    name: "Broken Heart",
    keywords: ["sad", "broken", "heart"],
    category: "reactions",
  },
  { emoji: "🔥", name: "Fire", keywords: ["fire", "lit", "hot", "awesome"], category: "reactions" },
  {
    emoji: "✨",
    name: "Sparkles",
    keywords: ["sparkles", "magic", "clean", "new"],
    category: "reactions",
  },
  {
    emoji: "💯",
    name: "100",
    keywords: ["100", "perfect", "agree", "facts"],
    category: "reactions",
  },
  {
    emoji: "⚡",
    name: "Zap",
    keywords: ["fast", "lightning", "power", "speed"],
    category: "reactions",
  },
  { emoji: "💥", name: "Boom", keywords: ["boom", "crash", "explosion"], category: "reactions" },
  { emoji: "⭐", name: "Star", keywords: ["star", "favorite"], category: "reactions" },
  { emoji: "🌟", name: "Glowing Star", keywords: ["star", "shine"], category: "reactions" },
  {
    emoji: "🏆",
    name: "Trophy",
    keywords: ["win", "winner", "trophy", "gg"],
    category: "reactions",
  },
  {
    emoji: "🎯",
    name: "Bullseye",
    keywords: ["target", "exact", "spot on"],
    category: "reactions",
  },
  {
    emoji: "✅",
    name: "Check Mark",
    keywords: ["done", "yes", "pass", "ok", "check"],
    category: "reactions",
  },
  {
    emoji: "❌",
    name: "Cross Mark",
    keywords: ["no", "fail", "error", "stop"],
    category: "reactions",
  },
  { emoji: "⚠️", name: "Warning", keywords: ["warn", "alert", "careful"], category: "reactions" },
  { emoji: "🚨", name: "Alert", keywords: ["incident", "urgent", "siren"], category: "reactions" },
  { emoji: "❓", name: "Question", keywords: ["question", "what", "why"], category: "reactions" },
  {
    emoji: "❗",
    name: "Exclamation",
    keywords: ["important", "wow", "alert"],
    category: "reactions",
  },
  {
    emoji: "💬",
    name: "Speech Bubble",
    keywords: ["chat", "comment", "talk"],
    category: "reactions",
  },

  // Dev & Fun
  { emoji: "🚀", name: "Rocket", keywords: ["ship", "launch", "deploy", "fast"], category: "dev" },
  { emoji: "💻", name: "Laptop", keywords: ["code", "dev", "work", "computer"], category: "dev" },
  { emoji: "🐛", name: "Bug", keywords: ["bug", "issue", "fix"], category: "dev" },
  { emoji: "🔧", name: "Wrench", keywords: ["fix", "tool", "config"], category: "dev" },
  { emoji: "⚙️", name: "Gear", keywords: ["settings", "system", "build"], category: "dev" },
  { emoji: "🧪", name: "Test Tube", keywords: ["test", "experiment", "qa"], category: "dev" },
  { emoji: "📦", name: "Package", keywords: ["release", "build", "bundle"], category: "dev" },
  { emoji: "🔒", name: "Lock", keywords: ["security", "auth", "private"], category: "dev" },
  { emoji: "🔑", name: "Key", keywords: ["key", "secret", "token"], category: "dev" },
  { emoji: "💡", name: "Light Bulb", keywords: ["idea", "tip", "aha"], category: "dev" },
  { emoji: "📌", name: "Pushpin", keywords: ["pin", "note", "important"], category: "dev" },
  { emoji: "📝", name: "Memo", keywords: ["note", "doc", "write", "edit"], category: "dev" },
  { emoji: "📊", name: "Bar Chart", keywords: ["stats", "metrics", "data"], category: "dev" },
  { emoji: "⏳", name: "Hourglass", keywords: ["wait", "loading", "soon"], category: "dev" },
  { emoji: "☕", name: "Coffee", keywords: ["coffee", "morning", "gm", "break"], category: "dev" },
  { emoji: "🍕", name: "Pizza", keywords: ["pizza", "food", "lunch"], category: "dev" },
  { emoji: "🍺", name: "Beer", keywords: ["beer", "friday", "cheers"], category: "dev" },
  { emoji: "🎵", name: "Music", keywords: ["music", "vibe", "song"], category: "dev" },
  { emoji: "🎮", name: "Game", keywords: ["game", "play", "fun"], category: "dev" },
  { emoji: "🐱", name: "Cat", keywords: ["cat", "kitty", "meow"], category: "dev" },
  { emoji: "🐶", name: "Dog", keywords: ["dog", "puppy", "good boy"], category: "dev" },
  { emoji: "🦉", name: "Owl", keywords: ["owl", "night", "wise"], category: "dev" },
  { emoji: "🐉", name: "Dragon", keywords: ["dragon", "epic", "fire"], category: "dev" },
  { emoji: "🐢", name: "Turtle", keywords: ["turtle", "slow", "chill"], category: "dev" },
];

// Deduplicate catalog entries by emoji character so keys are always unique.
export const UNIQUE_EMOJI_CATALOG: readonly EmojiItem[] = (() => {
  const seen = new Set<string>();
  return EMOJI_CATALOG.filter((item) => {
    if (seen.has(item.emoji)) return false;
    seen.add(item.emoji);
    return true;
  });
})();

export type StickerPackId = "mascots" | "vibes";

export interface StickerPack {
  id: StickerPackId;
  label: string;
  icon: string;
}

export const STICKER_PACKS: readonly StickerPack[] = [
  { id: "mascots", label: "ADI Mascots", icon: "🐾" },
  { id: "vibes", label: "Vibes", icon: "✨" },
];

export interface MascotSticker {
  kind: "mascot";
  id: string;
  pack: "mascots";
  label: string;
  caption: string;
  emoji: string;
  imageSrc: string;
  bgFrom: string;
  bgTo: string;
  badgeBg: string;
  keywords: readonly string[];
}

export interface VibeSticker {
  kind: "vibe";
  id: string;
  pack: "vibes";
  label: string;
  caption: string;
  emoji: string;
  accentFrom: string;
  accentTo: string;
  badgeText: string;
  keywords: readonly string[];
}

export type MessengerSticker = MascotSticker | VibeSticker;

const AVATAR_SRC_BY_ID = new Map(PREDEFINED_AGENT_AVATARS.map((a) => [a.id, a.src]));

function mascotSrc(id: string): string {
  return AVATAR_SRC_BY_ID.get(id) ?? "";
}

export const MESSENGER_STICKERS: readonly MessengerSticker[] = [
  // ADI Mascots pack (bundled high-res animal illustrations with expressive captions)
  {
    kind: "mascot",
    id: "mascot-cat-gm",
    pack: "mascots",
    label: "GM!",
    caption: "GM!",
    emoji: "☕",
    imageSrc: mascotSrc("cat_v1"),
    bgFrom: "#fbbf24",
    bgTo: "#f97316",
    badgeBg: "#ea580c",
    keywords: ["gm", "morning", "cat", "hi", "hello", "coffee"],
  },
  {
    kind: "mascot",
    id: "mascot-dog-lgtm",
    pack: "mascots",
    label: "LGTM!",
    caption: "LGTM!",
    emoji: "👍",
    imageSrc: mascotSrc("dog_v1"),
    bgFrom: "#34d399",
    bgTo: "#059669",
    badgeBg: "#047857",
    keywords: ["lgtm", "approve", "good", "dog", "yes", "ok"],
  },
  {
    kind: "mascot",
    id: "mascot-dragon-ship",
    pack: "mascots",
    label: "Ship it!",
    caption: "SHIP IT!",
    emoji: "🚀",
    imageSrc: mascotSrc("dragon_v1"),
    bgFrom: "#fb7185",
    bgTo: "#e11d48",
    badgeBg: "#be123c",
    keywords: ["ship", "deploy", "launch", "dragon", "fire", "go"],
  },
  {
    kind: "mascot",
    id: "mascot-owl-hmm",
    pack: "mascots",
    label: "Hmm…",
    caption: "HMM…",
    emoji: "🤔",
    imageSrc: mascotSrc("owl_v1"),
    bgFrom: "#818cf8",
    bgTo: "#4f46e5",
    badgeBg: "#4338ca",
    keywords: ["hmm", "think", "owl", "review", "wonder"],
  },
  {
    kind: "mascot",
    id: "mascot-horse-onit",
    pack: "mascots",
    label: "On it!",
    caption: "ON IT!",
    emoji: "⚡",
    imageSrc: mascotSrc("horse_v1"),
    bgFrom: "#38bdf8",
    bgTo: "#0284c7",
    badgeBg: "#0369a1",
    keywords: ["on it", "fast", "horse", "roger", "doing"],
  },
  {
    kind: "mascot",
    id: "mascot-rabbit-yay",
    pack: "mascots",
    label: "Yay!",
    caption: "YAY!",
    emoji: "🎉",
    imageSrc: mascotSrc("rabbit_v1"),
    bgFrom: "#f472b6",
    bgTo: "#db2777",
    badgeBg: "#be185d",
    keywords: ["yay", "party", "happy", "rabbit", "woohoo"],
  },
  {
    kind: "mascot",
    id: "mascot-rabbit-pls",
    pack: "mascots",
    label: "Pls?",
    caption: "PLS?",
    emoji: "🥺",
    imageSrc: mascotSrc("rabbit_v2"),
    bgFrom: "#c084fc",
    bgTo: "#9333ea",
    badgeBg: "#7e22ce",
    keywords: ["pls", "please", "cute", "rabbit", "beg"],
  },
  {
    kind: "mascot",
    id: "mascot-turtle-chill",
    pack: "mascots",
    label: "All good",
    caption: "ALL GOOD",
    emoji: "😌",
    imageSrc: mascotSrc("turtle_v1"),
    bgFrom: "#2dd4bf",
    bgTo: "#0d9488",
    badgeBg: "#0f766e",
    keywords: ["chill", "good", "fine", "turtle", "calm"],
  },
  {
    kind: "mascot",
    id: "mascot-turtle-wait",
    pack: "mascots",
    label: "Loading…",
    caption: "LOADING…",
    emoji: "⏳",
    imageSrc: mascotSrc("turtle_v2"),
    bgFrom: "#94a3b8",
    bgTo: "#475569",
    badgeBg: "#334155",
    keywords: ["wait", "loading", "slow", "turtle", "soon"],
  },
  {
    kind: "mascot",
    id: "mascot-croc-bug",
    pack: "mascots",
    label: "Bug found!",
    caption: "BUG FOUND",
    emoji: "🐛",
    imageSrc: mascotSrc("crocodile_v1"),
    bgFrom: "#a3e635",
    bgTo: "#65a30d",
    badgeBg: "#4d7c0f",
    keywords: ["bug", "fix", "croc", "crocodile", "issue"],
  },
  {
    kind: "mascot",
    id: "mascot-snake-sus",
    pack: "mascots",
    label: "Sus…",
    caption: "SUS…",
    emoji: "👀",
    imageSrc: mascotSrc("snake_v1"),
    bgFrom: "#facc15",
    bgTo: "#ca8a04",
    badgeBg: "#a16207",
    keywords: ["sus", "eyes", "snake", "hmm", "wait"],
  },
  {
    kind: "mascot",
    id: "mascot-spider-debug",
    pack: "mascots",
    label: "Debugging",
    caption: "DEBUGGING",
    emoji: "💻",
    imageSrc: mascotSrc("spider_v1"),
    bgFrom: "#64748b",
    bgTo: "#1e293b",
    badgeBg: "#0f172a",
    keywords: ["debug", "code", "spider", "work", "hack"],
  },
  {
    kind: "mascot",
    id: "mascot-jelly-vibe",
    pack: "mascots",
    label: "Vibing",
    caption: "VIBING",
    emoji: "✨",
    imageSrc: mascotSrc("jellyfish_v1"),
    bgFrom: "#e879f9",
    bgTo: "#7c3aed",
    badgeBg: "#6d28d9",
    keywords: ["vibe", "vibing", "jellyfish", "sparkle", "chill"],
  },

  // Vibes & Reactions pack (bold die-cut badge stickers)
  {
    kind: "vibe",
    id: "vibe-ship-it",
    pack: "vibes",
    label: "Ship it!",
    caption: "SHIP IT!",
    emoji: "🚀",
    accentFrom: "#f97316",
    accentTo: "#ef4444",
    badgeText: "SHIP IT!",
    keywords: ["ship", "launch", "deploy", "rocket"],
  },
  {
    kind: "vibe",
    id: "vibe-lgtm",
    pack: "vibes",
    label: "LGTM",
    caption: "LGTM",
    emoji: "✅",
    accentFrom: "#10b981",
    accentTo: "#059669",
    badgeText: "LGTM",
    keywords: ["lgtm", "approved", "check", "done", "ok"],
  },
  {
    kind: "vibe",
    id: "vibe-fire",
    pack: "vibes",
    label: "Pure fire",
    caption: "FIRE!",
    emoji: "🔥",
    accentFrom: "#f59e0b",
    accentTo: "#dc2626",
    badgeText: "FIRE!",
    keywords: ["fire", "lit", "awesome", "hot"],
  },
  {
    kind: "vibe",
    id: "vibe-lol",
    pack: "vibes",
    label: "LOL",
    caption: "HAHAHA!",
    emoji: "😂",
    accentFrom: "#eab308",
    accentTo: "#f97316",
    badgeText: "HAHAHA!",
    keywords: ["lol", "haha", "laugh", "funny"],
  },
  {
    kind: "vibe",
    id: "vibe-mind-blown",
    pack: "vibes",
    label: "Mind blown",
    caption: "WHOA!",
    emoji: "🤯",
    accentFrom: "#ec4899",
    accentTo: "#8b5cf6",
    badgeText: "WHOA!",
    keywords: ["mind blown", "whoa", "wow", "boom"],
  },
  {
    kind: "vibe",
    id: "vibe-coffee",
    pack: "vibes",
    label: "Coffee first",
    caption: "COFFEE",
    emoji: "☕",
    accentFrom: "#b45309",
    accentTo: "#78350f",
    badgeText: "COFFEE",
    keywords: ["coffee", "break", "morning", "gm"],
  },
  {
    kind: "vibe",
    id: "vibe-rip",
    pack: "vibes",
    label: "RIP",
    caption: "R.I.P.",
    emoji: "💀",
    accentFrom: "#64748b",
    accentTo: "#334155",
    badgeText: "R.I.P.",
    keywords: ["rip", "dead", "oof", "skull"],
  },
  {
    kind: "vibe",
    id: "vibe-100",
    pack: "vibes",
    label: "100%",
    caption: "FACTS",
    emoji: "💯",
    accentFrom: "#ef4444",
    accentTo: "#b91c1c",
    badgeText: "FACTS",
    keywords: ["100", "facts", "true", "agree"],
  },
  {
    kind: "vibe",
    id: "vibe-eyes",
    pack: "vibes",
    label: "Watching",
    caption: "LOOKING",
    emoji: "👀",
    accentFrom: "#0ea5e9",
    accentTo: "#2563eb",
    badgeText: "LOOKING",
    keywords: ["eyes", "looking", "review", "watching"],
  },
  {
    kind: "vibe",
    id: "vibe-love",
    pack: "vibes",
    label: "Love it",
    caption: "LOVE IT",
    emoji: "❤️",
    accentFrom: "#f43f5e",
    accentTo: "#db2777",
    badgeText: "LOVE IT",
    keywords: ["love", "heart", "thanks", "nice"],
  },
  {
    kind: "vibe",
    id: "vibe-sorry",
    pack: "vibes",
    label: "My bad",
    caption: "MY BAD",
    emoji: "🙏",
    accentFrom: "#6366f1",
    accentTo: "#7c3aed",
    badgeText: "MY BAD",
    keywords: ["sorry", "my bad", "oops", "thanks"],
  },
  {
    kind: "vibe",
    id: "vibe-party",
    pack: "vibes",
    label: "Let’s go!",
    caption: "LET’S GO!",
    emoji: "🎉",
    accentFrom: "#d946ef",
    accentTo: "#f97316",
    badgeText: "LET’S GO!",
    keywords: ["party", "lets go", "celebrate", "gg", "yay"],
  },
];

const STICKER_BY_ID = new Map(MESSENGER_STICKERS.map((s) => [s.id, s]));

const STICKER_TOKEN_RE = /^\[sticker:([a-z0-9][a-z0-9_-]{0,63})\]$/;

/** Encode a sticker id into a clean wire/markdown-safe message token. */
export function stickerToken(id: string): string {
  return `[sticker:${id}]`;
}

/** Parse a standalone sticker message (`[sticker:<id>]`) back into its sticker definition. */
export function parseStickerMessage(text: string): MessengerSticker | null {
  const match = text.trim().match(STICKER_TOKEN_RE);
  if (!match) return null;
  return STICKER_BY_ID.get(match[1] ?? "") ?? null;
}

/** Format a message snippet for sidebar previews and reply quotes (expands sticker and GIF tokens). */
export function formatMessengerPreview(text: string): string {
  const sticker = parseStickerMessage(text);
  if (sticker) return `${sticker.emoji} ${sticker.label}`;
  return formatGifPreview(text);
}

/** Filter emojis by category or search query. */
export function filterEmojis(query: string, category?: EmojiCategoryId): readonly EmojiItem[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return category
      ? UNIQUE_EMOJI_CATALOG.filter((item) => item.category === category)
      : UNIQUE_EMOJI_CATALOG;
  }
  return UNIQUE_EMOJI_CATALOG.filter(
    (item) =>
      item.emoji === q ||
      item.name.toLowerCase().includes(q) ||
      item.keywords.some((kw) => kw.includes(q)),
  );
}

/** Filter stickers by pack or search query. */
export function filterStickers(query: string, pack?: StickerPackId): readonly MessengerSticker[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return pack ? MESSENGER_STICKERS.filter((s) => s.pack === pack) : MESSENGER_STICKERS;
  }
  return MESSENGER_STICKERS.filter(
    (s) =>
      s.id.includes(q) ||
      s.label.toLowerCase().includes(q) ||
      s.caption.toLowerCase().includes(q) ||
      s.emoji === q ||
      s.keywords.some((kw) => kw.includes(q)),
  );
}

// Match a single Extended_Pictographic cluster (optionally with VS16, skin tone, ZWJ, or regional flags).
const SINGLE_EMOJI_CLUSTER_RE =
  /^(?:(?:\p{Regional_Indicator}{2})|(?:[#*0-9]\uFE0F?\u20E3)|(?:\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*))$/u;

/**
 * Returns true when `text` consists purely of 1 to 3 emojis (and optional whitespace),
 * so the messenger can render Telegram-style large "jumboji" messages.
 */
export function isEmojiOnlyMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 48) return false;
  const compact = trimmed.replace(/\s+/g, "");
  if (!compact) return false;
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    let count = 0;
    for (const { segment } of segmenter.segment(compact)) {
      if (!SINGLE_EMOJI_CLUSTER_RE.test(segment)) return false;
      count += 1;
      if (count > 3) return false;
    }
    return count >= 1;
  }
  // Fallback without Intl.Segmenter: match 1–3 space-separated clusters.
  const parts = trimmed.split(/\s+/);
  return (
    parts.length >= 1 && parts.length <= 3 && parts.every((p) => SINGLE_EMOJI_CLUSTER_RE.test(p))
  );
}

const RECENT_EMOJI_KEY = "adi.messenger.recent-emoji.v1";
const RECENT_STICKERS_KEY = "adi.messenger.recent-stickers.v1";
const MAX_RECENT_EMOJI = 24;
const MAX_RECENT_STICKERS = 12;

function defaultStorage(): Storage | undefined {
  try {
    return typeof window !== "undefined" ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function loadRecentEmojis(storage = defaultStorage()): string[] {
  try {
    const raw = storage?.getItem(RECENT_EMOJI_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string" && item.length > 0)
      .slice(0, MAX_RECENT_EMOJI);
  } catch {
    return [];
  }
}

export function recordRecentEmoji(emoji: string, storage = defaultStorage()): string[] {
  const next = [emoji, ...loadRecentEmojis(storage).filter((e) => e !== emoji)].slice(
    0,
    MAX_RECENT_EMOJI,
  );
  try {
    storage?.setItem(RECENT_EMOJI_KEY, JSON.stringify(next));
  } catch {
    /* ignore storage errors */
  }
  return next;
}

export function loadRecentStickerIds(storage = defaultStorage()): string[] {
  try {
    const raw = storage?.getItem(RECENT_STICKERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((id): id is string => typeof id === "string" && STICKER_BY_ID.has(id))
      .slice(0, MAX_RECENT_STICKERS);
  } catch {
    return [];
  }
}

export function recordRecentStickerId(id: string, storage = defaultStorage()): string[] {
  if (!STICKER_BY_ID.has(id)) return loadRecentStickerIds(storage);
  const next = [id, ...loadRecentStickerIds(storage).filter((item) => item !== id)].slice(
    0,
    MAX_RECENT_STICKERS,
  );
  try {
    storage?.setItem(RECENT_STICKERS_KEY, JSON.stringify(next));
  } catch {
    /* ignore storage errors */
  }
  return next;
}

export function getStickerById(id: string): MessengerSticker | undefined {
  return STICKER_BY_ID.get(id);
}
