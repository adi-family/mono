import { formatGifPreview } from "./chat-gifs";
import { PREDEFINED_AGENT_AVATARS } from "./agent-avatars";

export interface EmojiItem {
  emoji: string;
  shortcode: string;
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
  {
    emoji: "😀",
    shortcode: "grinning",
    name: "Grinning",
    keywords: ["smile", "happy", "grin"],
    category: "smiles",
  },
  {
    emoji: "😄",
    shortcode: "smile",
    name: "Smile",
    keywords: ["smile", "happy", "joy", "grin"],
    category: "smiles",
  },
  {
    emoji: "😁",
    shortcode: "grin",
    name: "Beaming",
    keywords: ["grin", "happy", "cheese", "beaming"],
    category: "smiles",
  },
  {
    emoji: "😂",
    shortcode: "joy",
    name: "Joy",
    keywords: ["lol", "laugh", "haha", "tears", "lmao"],
    category: "smiles",
  },
  {
    emoji: "🤣",
    shortcode: "rofl",
    name: "ROFL",
    keywords: ["rofl", "lol", "laugh", "haha", "lmao"],
    category: "smiles",
  },
  {
    emoji: "😊",
    shortcode: "blush",
    name: "Blush",
    keywords: ["smile", "warm", "blush", "happy"],
    category: "smiles",
  },
  {
    emoji: "😇",
    shortcode: "innocent",
    name: "Innocent",
    keywords: ["angel", "halo", "innocent", "blessed"],
    category: "smiles",
  },
  {
    emoji: "😉",
    shortcode: "wink",
    name: "Wink",
    keywords: ["wink", "flirt"],
    category: "smiles",
  },
  {
    emoji: "😍",
    shortcode: "heart_eyes",
    name: "Heart Eyes",
    keywords: ["love", "heart", "wow", "crush"],
    category: "smiles",
  },
  {
    emoji: "🥰",
    shortcode: "smiling_face_with_hearts",
    name: "Smiling Hearts",
    keywords: ["love", "cute", "hearts", "adore"],
    category: "smiles",
  },
  {
    emoji: "😘",
    shortcode: "kissing_heart",
    name: "Kiss",
    keywords: ["kiss", "love", "muah"],
    category: "smiles",
  },
  {
    emoji: "😋",
    shortcode: "yum",
    name: "Yum",
    keywords: ["yum", "delicious", "tasty", "tongue"],
    category: "smiles",
  },
  {
    emoji: "😛",
    shortcode: "stuck_out_tongue",
    name: "Tongue",
    keywords: ["tongue", "playful", "tease"],
    category: "smiles",
  },
  {
    emoji: "😜",
    shortcode: "stuck_out_tongue_winking_eye",
    name: "Winking Tongue",
    keywords: ["tongue", "wink", "crazy", "jk"],
    category: "smiles",
  },
  {
    emoji: "🤪",
    shortcode: "zany_face",
    name: "Zany",
    keywords: ["crazy", "goofy", "wild", "silly"],
    category: "smiles",
  },
  {
    emoji: "😎",
    shortcode: "sunglasses",
    name: "Cool",
    keywords: ["cool", "sunglasses", "boss", "chill"],
    category: "smiles",
  },
  {
    emoji: "🤓",
    shortcode: "nerd_face",
    name: "Nerd",
    keywords: ["nerd", "geek", "glasses", "smart"],
    category: "smiles",
  },
  {
    emoji: "🤩",
    shortcode: "star_struck",
    name: "Star Struck",
    keywords: ["wow", "amazing", "star", "excited"],
    category: "smiles",
  },
  {
    emoji: "🥳",
    shortcode: "partying_face",
    name: "Party Face",
    keywords: ["party", "celebrate", "bday", "birthday"],
    category: "smiles",
  },
  {
    emoji: "😏",
    shortcode: "smirk",
    name: "Smirk",
    keywords: ["smirk", "sly", "smug"],
    category: "smiles",
  },
  {
    emoji: "😌",
    shortcode: "relieved",
    name: "Relieved",
    keywords: ["chill", "calm", "phew", "peace"],
    category: "smiles",
  },
  {
    emoji: "🙂",
    shortcode: "slightly_smiling_face",
    name: "Slight Smile",
    keywords: ["ok", "fine", "smile"],
    category: "smiles",
  },
  {
    emoji: "🙃",
    shortcode: "upside_down_face",
    name: "Upside Down",
    keywords: ["sarcasm", "silly", "fine", "upside_down"],
    category: "smiles",
  },
  {
    emoji: "🫠",
    shortcode: "melting_face",
    name: "Melting",
    keywords: ["melt", "awkward", "hot", "embarrassed"],
    category: "smiles",
  },
  {
    emoji: "🤗",
    shortcode: "hugs",
    name: "Hugging",
    keywords: ["hug", "hugging", "warm", "welcome"],
    category: "smiles",
  },
  {
    emoji: "🤭",
    shortcode: "hand_over_mouth",
    name: "Giggle",
    keywords: ["oops", "giggle", "whoops", "teehee"],
    category: "smiles",
  },
  {
    emoji: "🫣",
    shortcode: "peeking_eye",
    name: "Peeking",
    keywords: ["peek", "shy", "nervous", "scared"],
    category: "smiles",
  },
  {
    emoji: "🤫",
    shortcode: "shushing_face",
    name: "Shushing",
    keywords: ["shh", "quiet", "secret", "hush"],
    category: "smiles",
  },
  {
    emoji: "🤔",
    shortcode: "thinking",
    name: "Thinking",
    keywords: ["think", "hmm", "wonder", "thinking_face"],
    category: "smiles",
  },
  {
    emoji: "🤨",
    shortcode: "raised_eyebrow",
    name: "Raised Eyebrow",
    keywords: ["sus", "doubt", "hmm", "skeptical"],
    category: "smiles",
  },
  {
    emoji: "🧐",
    shortcode: "monocle_face",
    name: "Monocle",
    keywords: ["inspect", "review", "hmm", "curious"],
    category: "smiles",
  },
  {
    emoji: "😐",
    shortcode: "neutral_face",
    name: "Neutral",
    keywords: ["meh", "poker", "blank", "neutral"],
    category: "smiles",
  },
  {
    emoji: "😑",
    shortcode: "expressionless",
    name: "Expressionless",
    keywords: ["done", "bruh", "blank", "deadpan"],
    category: "smiles",
  },
  {
    emoji: "😶",
    shortcode: "no_mouth",
    name: "No Mouth",
    keywords: ["speechless", "quiet", "silent"],
    category: "smiles",
  },
  {
    emoji: "🙄",
    shortcode: "roll_eyes",
    name: "Eye Roll",
    keywords: ["eyeroll", "whatever", "ugh", "annoyed"],
    category: "smiles",
  },
  {
    emoji: "😬",
    shortcode: "grimacing",
    name: "Grimace",
    keywords: ["yikes", "awkward", "oof", "cringe"],
    category: "smiles",
  },
  {
    emoji: "😮",
    shortcode: "open_mouth",
    name: "Surprised",
    keywords: ["wow", "oh", "gasp", "surprised"],
    category: "smiles",
  },
  {
    emoji: "🤯",
    shortcode: "exploding_head",
    name: "Mind Blown",
    keywords: ["mindblown", "mind_blown", "wow", "boom"],
    category: "smiles",
  },
  {
    emoji: "😳",
    shortcode: "flushed",
    name: "Flushed",
    keywords: ["shy", "oops", "whoa", "embarrassed"],
    category: "smiles",
  },
  {
    emoji: "🥺",
    shortcode: "pleading_face",
    name: "Pleading",
    keywords: ["please", "pls", "puppy", "beg", "sad"],
    category: "smiles",
  },
  {
    emoji: "🥹",
    shortcode: "holding_back_tears",
    name: "Holding Tears",
    keywords: ["aww", "touched", "proud", "tear", "cry"],
    category: "smiles",
  },
  {
    emoji: "😅",
    shortcode: "sweat_smile",
    name: "Sweat Smile",
    keywords: ["phew", "nervous", "haha", "sweat"],
    category: "smiles",
  },
  {
    emoji: "😓",
    shortcode: "sweat",
    name: "Downcast Sweat",
    keywords: ["tired", "stress", "hard", "sad"],
    category: "smiles",
  },
  {
    emoji: "😔",
    shortcode: "pensive",
    name: "Pensive",
    keywords: ["sad", "sorry", "down", "pensive"],
    category: "smiles",
  },
  {
    emoji: "😞",
    shortcode: "disappointed",
    name: "Disappointed",
    keywords: ["sad", "upset", "sorry", "disappointed"],
    category: "smiles",
  },
  {
    emoji: "😕",
    shortcode: "confused",
    name: "Confused",
    keywords: ["confused", "unsure", "huh", "puzzled"],
    category: "smiles",
  },
  {
    emoji: "🙁",
    shortcode: "slightly_frowning_face",
    name: "Slight Frown",
    keywords: ["frown", "sad", "unhappy"],
    category: "smiles",
  },
  {
    emoji: "😫",
    shortcode: "tired_face",
    name: "Tired",
    keywords: ["tired", "exhausted", "ugh", "whine"],
    category: "smiles",
  },
  {
    emoji: "😩",
    shortcode: "weary",
    name: "Weary",
    keywords: ["weary", "tired", "exhausted", "sad"],
    category: "smiles",
  },
  {
    emoji: "😰",
    shortcode: "cold_sweat",
    name: "Anxious Sweat",
    keywords: ["anxious", "nervous", "sweat", "worried"],
    category: "smiles",
  },
  {
    emoji: "😢",
    shortcode: "cry",
    name: "Cry",
    keywords: ["sad", "cry", "tear", "crying"],
    category: "smiles",
  },
  {
    emoji: "😭",
    shortcode: "sob",
    name: "Loudly Crying",
    keywords: ["sob", "cry", "crying", "sad", "tears", "lol"],
    category: "smiles",
  },
  {
    emoji: "😿",
    shortcode: "crying_cat_face",
    name: "Crying Cat",
    keywords: ["cry", "cat", "sad", "tear"],
    category: "smiles",
  },
  {
    emoji: "😤",
    shortcode: "triumph",
    name: "Huffing",
    keywords: ["triumph", "mad", "focus", "steam"],
    category: "smiles",
  },
  {
    emoji: "😠",
    shortcode: "angry",
    name: "Angry",
    keywords: ["angry", "mad", "annoyed"],
    category: "smiles",
  },
  {
    emoji: "🤬",
    shortcode: "cursing_face",
    name: "Swearing",
    keywords: ["angry", "curse", "rage", "mad", "bug"],
    category: "smiles",
  },
  {
    emoji: "😈",
    shortcode: "smiling_imp",
    name: "Devil",
    keywords: ["devil", "evil", "mischief", "horns"],
    category: "smiles",
  },
  {
    emoji: "😱",
    shortcode: "scream",
    name: "Scream",
    keywords: ["shock", "omg", "panic", "scared"],
    category: "smiles",
  },
  {
    emoji: "🥵",
    shortcode: "hot_face",
    name: "Hot",
    keywords: ["hot", "sweat", "heat"],
    category: "smiles",
  },
  {
    emoji: "🥶",
    shortcode: "cold_face",
    name: "Cold",
    keywords: ["cold", "freezing", "ice", "freeze"],
    category: "smiles",
  },
  {
    emoji: "😵",
    shortcode: "dizzy_face",
    name: "Dizzy",
    keywords: ["dizzy", "knocked_out", "whoa"],
    category: "smiles",
  },
  {
    emoji: "🥱",
    shortcode: "yawning_face",
    name: "Yawning",
    keywords: ["yawn", "bored", "sleepy", "tired"],
    category: "smiles",
  },
  {
    emoji: "😴",
    shortcode: "sleeping",
    name: "Sleeping",
    keywords: ["sleep", "zzz", "tired", "sleepy"],
    category: "smiles",
  },
  {
    emoji: "😷",
    shortcode: "mask",
    name: "Mask",
    keywords: ["mask", "sick", "cold"],
    category: "smiles",
  },
  {
    emoji: "🤒",
    shortcode: "face_with_thermometer",
    name: "Sick",
    keywords: ["sick", "ill", "fever"],
    category: "smiles",
  },
  {
    emoji: "🤮",
    shortcode: "vomiting_face",
    name: "Vomiting",
    keywords: ["gross", "ew", "puke", "sick"],
    category: "smiles",
  },
  {
    emoji: "🤠",
    shortcode: "cowboy_hat_face",
    name: "Cowboy",
    keywords: ["cowboy", "yeehaw", "howdy"],
    category: "smiles",
  },
  {
    emoji: "🤡",
    shortcode: "clown_face",
    name: "Clown",
    keywords: ["clown", "fool", "meme"],
    category: "smiles",
  },
  {
    emoji: "💀",
    shortcode: "skull",
    name: "Skull",
    keywords: ["dead", "rip", "lol", "skull"],
    category: "smiles",
  },
  {
    emoji: "👻",
    shortcode: "ghost",
    name: "Ghost",
    keywords: ["ghost", "spooky", "boo"],
    category: "smiles",
  },
  {
    emoji: "👽",
    shortcode: "alien",
    name: "Alien",
    keywords: ["alien", "space", "ufo"],
    category: "smiles",
  },
  {
    emoji: "🤖",
    shortcode: "robot",
    name: "Robot",
    keywords: ["bot", "ai", "agent", "robot_face"],
    category: "smiles",
  },
  {
    emoji: "💩",
    shortcode: "poop",
    name: "Poop",
    keywords: ["poop", "hankey", "crap", "bug"],
    category: "smiles",
  },

  // Gestures & People
  {
    emoji: "👍",
    shortcode: "+1",
    name: "Thumbs Up",
    keywords: ["thumbsup", "thumbs_up", "yes", "ok", "good", "lgtm", "like"],
    category: "gestures",
  },
  {
    emoji: "👎",
    shortcode: "-1",
    name: "Thumbs Down",
    keywords: ["thumbsdown", "thumbs_down", "no", "bad", "dislike"],
    category: "gestures",
  },
  {
    emoji: "👌",
    shortcode: "ok_hand",
    name: "OK Hand",
    keywords: ["ok", "nice", "perfect"],
    category: "gestures",
  },
  {
    emoji: "✌️",
    shortcode: "v",
    name: "Peace",
    keywords: ["peace", "victory", "v"],
    category: "gestures",
  },
  {
    emoji: "🤞",
    shortcode: "crossed_fingers",
    name: "Crossed Fingers",
    keywords: ["luck", "hope", "fingers"],
    category: "gestures",
  },
  {
    emoji: "🤘",
    shortcode: "metal",
    name: "Rock On",
    keywords: ["rock", "metal", "horns"],
    category: "gestures",
  },
  {
    emoji: "🤙",
    shortcode: "call_me_hand",
    name: "Call Me",
    keywords: ["call", "chill", "shaka"],
    category: "gestures",
  },
  {
    emoji: "✋",
    shortcode: "raised_hand",
    name: "Raised Hand",
    keywords: ["hand", "stop", "highfive"],
    category: "gestures",
  },
  {
    emoji: "👋",
    shortcode: "wave",
    name: "Wave",
    keywords: ["hi", "hello", "bye", "wave"],
    category: "gestures",
  },
  {
    emoji: "👏",
    shortcode: "clap",
    name: "Clap",
    keywords: ["clap", "bravo", "gg", "applause"],
    category: "gestures",
  },
  {
    emoji: "🙌",
    shortcode: "raised_hands",
    name: "Raising Hands",
    keywords: ["yay", "hooray", "celebrate", "praise"],
    category: "gestures",
  },
  {
    emoji: "🙏",
    shortcode: "pray",
    name: "Folded Hands",
    keywords: ["please", "thanks", "pray", "pls", "sorry"],
    category: "gestures",
  },
  {
    emoji: "🤝",
    shortcode: "handshake",
    name: "Handshake",
    keywords: ["deal", "agree", "team"],
    category: "gestures",
  },
  {
    emoji: "💪",
    shortcode: "muscle",
    name: "Flexed Biceps",
    keywords: ["strong", "power", "go", "flex"],
    category: "gestures",
  },
  {
    emoji: "🫡",
    shortcode: "saluting_face",
    name: "Salute",
    keywords: ["salute", "sir", "roger", "on it"],
    category: "gestures",
  },
  {
    emoji: "🫶",
    shortcode: "heart_hands",
    name: "Heart Hands",
    keywords: ["love", "thanks", "heart", "appreciate"],
    category: "gestures",
  },
  {
    emoji: "🤦",
    shortcode: "facepalm",
    name: "Facepalm",
    keywords: ["facepalm", "doh", "oops", "smh"],
    category: "gestures",
  },
  {
    emoji: "🤷",
    shortcode: "shrug",
    name: "Shrug",
    keywords: ["shrug", "idk", "dunno"],
    category: "gestures",
  },
  {
    emoji: "👀",
    shortcode: "eyes",
    name: "Eyes",
    keywords: ["eyes", "look", "watching", "review"],
    category: "gestures",
  },
  {
    emoji: "🧠",
    shortcode: "brain",
    name: "Brain",
    keywords: ["smart", "think", "idea"],
    category: "gestures",
  },
  {
    emoji: "☝️",
    shortcode: "point_up",
    name: "Point Up",
    keywords: ["actually", "note", "up"],
    category: "gestures",
  },
  {
    emoji: "👇",
    shortcode: "point_down",
    name: "Point Down",
    keywords: ["below", "down", "this"],
    category: "gestures",
  },
  {
    emoji: "👉",
    shortcode: "point_right",
    name: "Point Right",
    keywords: ["right", "look", "here"],
    category: "gestures",
  },
  {
    emoji: "🎉",
    shortcode: "tada",
    name: "Party Popper",
    keywords: ["party", "tada", "congrats", "ship", "hooray"],
    category: "gestures",
  },
  {
    emoji: "🎊",
    shortcode: "confetti_ball",
    name: "Confetti Ball",
    keywords: ["confetti", "party", "celebrate"],
    category: "gestures",
  },
  {
    emoji: "🥂",
    shortcode: "clinking_glasses",
    name: "Cheers",
    keywords: ["cheers", "toast", "celebrate"],
    category: "gestures",
  },

  // Reactions & Symbols
  {
    emoji: "❤️",
    shortcode: "heart",
    name: "Red Heart",
    keywords: ["heart", "red_heart", "love", "like"],
    category: "reactions",
  },
  {
    emoji: "❤️‍🔥",
    shortcode: "heart_on_fire",
    name: "Heart on Fire",
    keywords: ["heart", "fire", "love", "passion"],
    category: "reactions",
  },
  {
    emoji: "🧡",
    shortcode: "orange_heart",
    name: "Orange Heart",
    keywords: ["heart", "orange", "adi"],
    category: "reactions",
  },
  {
    emoji: "💛",
    shortcode: "yellow_heart",
    name: "Yellow Heart",
    keywords: ["heart", "yellow"],
    category: "reactions",
  },
  {
    emoji: "💚",
    shortcode: "green_heart",
    name: "Green Heart",
    keywords: ["heart", "green"],
    category: "reactions",
  },
  {
    emoji: "💙",
    shortcode: "blue_heart",
    name: "Blue Heart",
    keywords: ["heart", "blue"],
    category: "reactions",
  },
  {
    emoji: "💜",
    shortcode: "purple_heart",
    name: "Purple Heart",
    keywords: ["heart", "purple"],
    category: "reactions",
  },
  {
    emoji: "🖤",
    shortcode: "black_heart",
    name: "Black Heart",
    keywords: ["heart", "black"],
    category: "reactions",
  },
  {
    emoji: "💔",
    shortcode: "broken_heart",
    name: "Broken Heart",
    keywords: ["sad", "broken", "heart", "heartbreak"],
    category: "reactions",
  },
  {
    emoji: "🔥",
    shortcode: "fire",
    name: "Fire",
    keywords: ["fire", "lit", "hot", "awesome", "flame"],
    category: "reactions",
  },
  {
    emoji: "✨",
    shortcode: "sparkles",
    name: "Sparkles",
    keywords: ["sparkles", "magic", "clean", "new", "shiny"],
    category: "reactions",
  },
  {
    emoji: "💯",
    shortcode: "100",
    name: "100",
    keywords: ["100", "perfect", "agree", "facts"],
    category: "reactions",
  },
  {
    emoji: "⚡",
    shortcode: "zap",
    name: "Zap",
    keywords: ["fast", "lightning", "power", "speed", "bolt"],
    category: "reactions",
  },
  {
    emoji: "💥",
    shortcode: "boom",
    name: "Boom",
    keywords: ["boom", "crash", "explosion", "collision"],
    category: "reactions",
  },
  {
    emoji: "⭐",
    shortcode: "star",
    name: "Star",
    keywords: ["star", "favorite"],
    category: "reactions",
  },
  {
    emoji: "🌟",
    shortcode: "star2",
    name: "Glowing Star",
    keywords: ["star", "shine", "glowing_star"],
    category: "reactions",
  },
  {
    emoji: "🏆",
    shortcode: "trophy",
    name: "Trophy",
    keywords: ["win", "winner", "trophy", "gg"],
    category: "reactions",
  },
  {
    emoji: "🎯",
    shortcode: "dart",
    name: "Bullseye",
    keywords: ["target", "bullseye", "exact", "spot on"],
    category: "reactions",
  },
  {
    emoji: "✅",
    shortcode: "white_check_mark",
    name: "Check Mark",
    keywords: ["check", "done", "yes", "pass", "ok"],
    category: "reactions",
  },
  {
    emoji: "❌",
    shortcode: "x",
    name: "Cross Mark",
    keywords: ["no", "fail", "error", "stop", "cross"],
    category: "reactions",
  },
  {
    emoji: "⚠️",
    shortcode: "warning",
    name: "Warning",
    keywords: ["warn", "alert", "careful"],
    category: "reactions",
  },
  {
    emoji: "🚨",
    shortcode: "rotating_light",
    name: "Alert",
    keywords: ["incident", "urgent", "siren", "alert"],
    category: "reactions",
  },
  {
    emoji: "❓",
    shortcode: "question",
    name: "Question",
    keywords: ["question", "what", "why"],
    category: "reactions",
  },
  {
    emoji: "❗",
    shortcode: "exclamation",
    name: "Exclamation",
    keywords: ["important", "wow", "alert", "bang"],
    category: "reactions",
  },
  {
    emoji: "💬",
    shortcode: "speech_balloon",
    name: "Speech Bubble",
    keywords: ["chat", "comment", "talk", "bubble"],
    category: "reactions",
  },
  {
    emoji: "🚩",
    shortcode: "triangular_flag",
    name: "Red Flag",
    keywords: ["flag", "red_flag", "warning"],
    category: "reactions",
  },

  // Dev & Fun
  {
    emoji: "🚀",
    shortcode: "rocket",
    name: "Rocket",
    keywords: ["ship", "launch", "deploy", "fast"],
    category: "dev",
  },
  {
    emoji: "💻",
    shortcode: "computer",
    name: "Laptop",
    keywords: ["code", "dev", "work", "laptop"],
    category: "dev",
  },
  {
    emoji: "🐛",
    shortcode: "bug",
    name: "Bug",
    keywords: ["bug", "issue", "fix"],
    category: "dev",
  },
  {
    emoji: "🔧",
    shortcode: "wrench",
    name: "Wrench",
    keywords: ["fix", "tool", "config"],
    category: "dev",
  },
  {
    emoji: "⚙️",
    shortcode: "gear",
    name: "Gear",
    keywords: ["settings", "system", "build"],
    category: "dev",
  },
  {
    emoji: "🧪",
    shortcode: "test_tube",
    name: "Test Tube",
    keywords: ["test", "experiment", "qa"],
    category: "dev",
  },
  {
    emoji: "📦",
    shortcode: "package",
    name: "Package",
    keywords: ["release", "build", "bundle", "box"],
    category: "dev",
  },
  {
    emoji: "🔒",
    shortcode: "lock",
    name: "Lock",
    keywords: ["security", "auth", "private"],
    category: "dev",
  },
  {
    emoji: "🔑",
    shortcode: "key",
    name: "Key",
    keywords: ["key", "secret", "token"],
    category: "dev",
  },
  {
    emoji: "💡",
    shortcode: "bulb",
    name: "Light Bulb",
    keywords: ["idea", "tip", "aha", "lightbulb"],
    category: "dev",
  },
  {
    emoji: "📌",
    shortcode: "pushpin",
    name: "Pushpin",
    keywords: ["pin", "note", "important"],
    category: "dev",
  },
  {
    emoji: "📝",
    shortcode: "memo",
    name: "Memo",
    keywords: ["note", "doc", "write", "edit"],
    category: "dev",
  },
  {
    emoji: "📊",
    shortcode: "bar_chart",
    name: "Bar Chart",
    keywords: ["stats", "metrics", "data", "chart"],
    category: "dev",
  },
  {
    emoji: "🔗",
    shortcode: "link",
    name: "Link",
    keywords: ["link", "url", "chain"],
    category: "dev",
  },
  {
    emoji: "🔔",
    shortcode: "bell",
    name: "Bell",
    keywords: ["bell", "notify", "notification", "ping"],
    category: "dev",
  },
  {
    emoji: "⏰",
    shortcode: "alarm_clock",
    name: "Alarm Clock",
    keywords: ["clock", "time", "alarm", "deadline"],
    category: "dev",
  },
  {
    emoji: "⏳",
    shortcode: "hourglass",
    name: "Hourglass",
    keywords: ["wait", "loading", "soon"],
    category: "dev",
  },
  {
    emoji: "🗑️",
    shortcode: "wastebasket",
    name: "Trash",
    keywords: ["trash", "delete", "remove", "bin"],
    category: "dev",
  },
  {
    emoji: "💰",
    shortcode: "moneybag",
    name: "Money Bag",
    keywords: ["money", "cash", "rich", "price"],
    category: "dev",
  },
  {
    emoji: "💎",
    shortcode: "gem",
    name: "Gem",
    keywords: ["gem", "diamond", "rare", "precious"],
    category: "dev",
  },
  {
    emoji: "🎁",
    shortcode: "gift",
    name: "Gift",
    keywords: ["gift", "present", "birthday"],
    category: "dev",
  },
  {
    emoji: "🎂",
    shortcode: "birthday",
    name: "Birthday Cake",
    keywords: ["cake", "bday", "birthday", "party"],
    category: "dev",
  },
  {
    emoji: "☕",
    shortcode: "coffee",
    name: "Coffee",
    keywords: ["coffee", "morning", "gm", "break"],
    category: "dev",
  },
  {
    emoji: "🍕",
    shortcode: "pizza",
    name: "Pizza",
    keywords: ["pizza", "food", "lunch"],
    category: "dev",
  },
  {
    emoji: "🍔",
    shortcode: "hamburger",
    name: "Burger",
    keywords: ["burger", "food", "lunch"],
    category: "dev",
  },
  {
    emoji: "🍺",
    shortcode: "beer",
    name: "Beer",
    keywords: ["beer", "friday", "cheers"],
    category: "dev",
  },
  {
    emoji: "🍷",
    shortcode: "wine_glass",
    name: "Wine",
    keywords: ["wine", "drink", "cheers"],
    category: "dev",
  },
  {
    emoji: "☀️",
    shortcode: "sunny",
    name: "Sun",
    keywords: ["sun", "sunny", "day", "bright"],
    category: "dev",
  },
  {
    emoji: "🌙",
    shortcode: "moon",
    name: "Moon",
    keywords: ["moon", "night", "sleep"],
    category: "dev",
  },
  {
    emoji: "🌈",
    shortcode: "rainbow",
    name: "Rainbow",
    keywords: ["rainbow", "color", "pride"],
    category: "dev",
  },
  {
    emoji: "❄️",
    shortcode: "snowflake",
    name: "Snowflake",
    keywords: ["snow", "cold", "winter", "freeze"],
    category: "dev",
  },
  {
    emoji: "🌹",
    shortcode: "rose",
    name: "Rose",
    keywords: ["rose", "flower", "love"],
    category: "dev",
  },
  {
    emoji: "🍀",
    shortcode: "four_leaf_clover",
    name: "Clover",
    keywords: ["clover", "luck", "lucky"],
    category: "dev",
  },
  {
    emoji: "🎵",
    shortcode: "musical_note",
    name: "Music",
    keywords: ["music", "vibe", "song"],
    category: "dev",
  },
  {
    emoji: "🎮",
    shortcode: "video_game",
    name: "Game",
    keywords: ["game", "play", "fun", "gaming"],
    category: "dev",
  },
  {
    emoji: "🐱",
    shortcode: "cat",
    name: "Cat",
    keywords: ["cat", "kitty", "meow"],
    category: "dev",
  },
  {
    emoji: "🐶",
    shortcode: "dog",
    name: "Dog",
    keywords: ["dog", "puppy", "good boy"],
    category: "dev",
  },
  {
    emoji: "🦉",
    shortcode: "owl",
    name: "Owl",
    keywords: ["owl", "night", "wise"],
    category: "dev",
  },
  {
    emoji: "🐉",
    shortcode: "dragon",
    name: "Dragon",
    keywords: ["dragon", "epic", "fire"],
    category: "dev",
  },
  {
    emoji: "🐢",
    shortcode: "turtle",
    name: "Turtle",
    keywords: ["turtle", "slow", "chill"],
    category: "dev",
  },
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
  const q = query
    .trim()
    .replace(/^:+|:+$/g, "")
    .toLowerCase();
  if (!q) {
    return category
      ? UNIQUE_EMOJI_CATALOG.filter((item) => item.category === category)
      : UNIQUE_EMOJI_CATALOG;
  }
  const normalized = q.replace(/-/g, "_");
  return UNIQUE_EMOJI_CATALOG.filter(
    (item) =>
      item.emoji === q ||
      item.shortcode.includes(q) ||
      item.shortcode.includes(normalized) ||
      item.name.toLowerCase().includes(q) ||
      item.keywords.some((kw) => kw.includes(q) || kw.includes(normalized)),
  );
}

export interface EmojiShortcodeTrigger {
  start: number;
  end: number;
  query: string;
}

// Requires at least 2 characters after `:` so single-character emoticons like `:D`, `:P`, `:O`, `:3`
// never hijack Enter-to-send, while `:cr`, `:cry`, `:+1`, `:-1`, `:ok`, `:hi` trigger immediately.
const ACTIVE_EMOJI_SHORTCODE_RE = /(?:^|[\s(\[{"'«„“‘]):([a-zA-Z0-9_+-]{2,32})$/;
const COMPLETED_EMOJI_SHORTCODE_RE = /(?:^|[\s(\[{"'«„“‘]):([a-zA-Z0-9_+-]{2,32}):$/;
const UNCLOSED_ADI_REF_RE = /!?\[\[[^\[\]\r\n]*$/;

function normalizeShortcode(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  // Preserve `:+1` / `:-1` verbatim; normalize kebab-case like `heart-eyes` to `heart_eyes`.
  if (trimmed === "+1" || trimmed === "-1") return trimmed;
  return trimmed.replace(/-/g, "_");
}

const EXACT_SHORTCODE_MAP: ReadonlyMap<string, EmojiItem> = (() => {
  const map = new Map<string, EmojiItem>();
  for (const item of UNIQUE_EMOJI_CATALOG) {
    map.set(normalizeShortcode(item.shortcode), item);
  }
  for (const item of UNIQUE_EMOJI_CATALOG) {
    for (const kw of item.keywords) {
      if (kw.includes(" ")) continue;
      const key = normalizeShortcode(kw);
      if (!map.has(key)) {
        map.set(key, item);
      }
    }
  }
  return map;
})();

/**
 * Detect an in-progress Telegram-style `:shortcode` query (e.g. `:cry`) immediately before the
 * caret. Returns the exact character range of `:query` so callers can replace it cleanly.
 */
export function detectEmojiShortcodeTrigger(
  text: string,
  caretOffset = text.length,
): EmojiShortcodeTrigger | null {
  if (!text) return null;
  const limit = Math.max(0, Math.min(caretOffset, text.length));
  const before = text.slice(0, limit);
  if (UNCLOSED_ADI_REF_RE.test(before)) return null;
  const match = before.match(ACTIVE_EMOJI_SHORTCODE_RE);
  if (!match || match.index === undefined) return null;
  const colonOffset = match[0].startsWith(":") ? 0 : 1;
  return {
    start: match.index + colonOffset,
    end: limit,
    query: match[1] ?? "",
  };
}

/** Resolve an exact shortcode (such as `cry`, `sob`, `+1`, `thumbsup`) to its emoji entry. */
export function resolveExactEmojiShortcode(code: string): EmojiItem | undefined {
  if (!code) return undefined;
  return EXACT_SHORTCODE_MAP.get(normalizeShortcode(code));
}

/**
 * Detect a freshly closed `:shortcode:` token (e.g. `:cry:`) immediately before the caret when it
 * matches a known emoji shortcode.
 */
export function detectCompletedEmojiShortcode(
  text: string,
  caretOffset = text.length,
): { start: number; end: number; item: EmojiItem } | null {
  if (!text) return null;
  const limit = Math.max(0, Math.min(caretOffset, text.length));
  const before = text.slice(0, limit);
  if (UNCLOSED_ADI_REF_RE.test(before)) return null;
  const match = before.match(COMPLETED_EMOJI_SHORTCODE_RE);
  if (!match || match.index === undefined) return null;
  const item = resolveExactEmojiShortcode(match[1] ?? "");
  if (!item) return null;
  const colonOffset = match[0].startsWith(":") ? 0 : 1;
  return {
    start: match.index + colonOffset,
    end: limit,
    item,
  };
}

function emojiMatchTier(item: EmojiItem, rawQuery: string, normalizedQuery: string): number {
  const code = normalizeShortcode(item.shortcode);
  if (code === normalizedQuery || item.shortcode === rawQuery) return 0;

  const keywords = item.keywords.map((kw) => normalizeShortcode(kw));
  if (keywords.some((kw) => kw === normalizedQuery)) return 1;

  if (code.startsWith(normalizedQuery) || item.shortcode.startsWith(rawQuery)) return 2;

  const nameLower = item.name.toLowerCase();
  const nameWords = nameLower.split(/\s+/);
  if (
    keywords.some((kw) => kw.startsWith(normalizedQuery)) ||
    nameWords.some((word) => word.startsWith(rawQuery))
  ) {
    return 3;
  }

  if (
    code.includes(normalizedQuery) ||
    nameLower.includes(rawQuery) ||
    keywords.some((kw) => kw.includes(normalizedQuery))
  ) {
    return 4;
  }

  return -1;
}

/**
 * Rank emoji suggestions for a `:shortcode` query (exact shortcode > exact keyword > shortcode
 * prefix > keyword/name prefix > substring), preferring recently used emojis within the same tier.
 */
export function suggestEmojisForShortcode(
  query: string,
  options?: { recentEmojis?: readonly string[]; limit?: number },
): EmojiItem[] {
  const rawQuery = query.trim().toLowerCase();
  if (rawQuery.length < 2) return [];
  const normalizedQuery = normalizeShortcode(rawQuery);
  const recentRank = new Map<string, number>();
  (options?.recentEmojis ?? []).forEach((emoji, idx) => {
    if (!recentRank.has(emoji)) recentRank.set(emoji, idx);
  });
  const limit = options?.limit ?? 10;

  const scored: Array<{ item: EmojiItem; tier: number; recent: number; index: number }> = [];
  UNIQUE_EMOJI_CATALOG.forEach((item, index) => {
    const tier = emojiMatchTier(item, rawQuery, normalizedQuery);
    if (tier < 0) return;
    scored.push({
      item,
      tier,
      recent: recentRank.get(item.emoji) ?? Number.MAX_SAFE_INTEGER,
      index,
    });
  });

  scored.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.recent !== b.recent) return a.recent - b.recent;
    if (a.item.shortcode.length !== b.item.shortcode.length) {
      return a.item.shortcode.length - b.item.shortcode.length;
    }
    return a.index - b.index;
  });

  return scored.slice(0, limit).map((entry) => entry.item);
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
