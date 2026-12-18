import { appChatTranscriptEntries } from "./chat-transcript/transcript-entries";
import type { AppChatTranscriptProps } from "./chat-transcript/types";

export { AppChatAttachments } from "./chat-transcript/AppChatAttachments";
export { appChatTranscriptEntries } from "./chat-transcript/transcript-entries";
export type { AppChatTranscriptProps } from "./chat-transcript/types";

export function AppChatTranscript(props: AppChatTranscriptProps) {
  return appChatTranscriptEntries(props);
}
