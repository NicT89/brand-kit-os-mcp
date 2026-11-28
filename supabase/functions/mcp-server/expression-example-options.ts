/**
 * Canonical option lists for `expression_examples`.
 *
 * These MUST match the CHECK constraints on the table
 * (migration 20251229043541_*): any other value is rejected by Postgres
 * with an opaque constraint error, which is exactly what agents were
 * hitting by trial and error. Surfaced via
 * `list_expression_example_platforms` / `list_expression_example_context_types`.
 */

export interface ExpressionExampleOption {
  value: string;
  label: string;
  description: string;
}

export const EXPRESSION_EXAMPLE_PLATFORMS: readonly ExpressionExampleOption[] = [
  { value: "reddit", label: "Reddit", description: "Subreddit posts, comments, and replies." },
  { value: "linkedin", label: "LinkedIn", description: "Posts, articles, and comments." },
  { value: "instagram", label: "Instagram", description: "Feed captions, Reels, and Stories." },
  { value: "facebook", label: "Facebook", description: "Page and group posts and comments." },
  { value: "tiktok", label: "TikTok", description: "Short-form video captions." },
  { value: "youtube", label: "YouTube", description: "Titles, descriptions, and community posts." },
  { value: "twitter", label: "Twitter / X", description: "Tweets, replies, and threads." },
  { value: "email", label: "Email", description: "Newsletters, lifecycle, and outreach copy." },
  { value: "chat", label: "Chat", description: "Live chat, support, and in-product messaging." },
  { value: "other", label: "Other", description: "Anything else, including blog and website copy." },
];

export const EXPRESSION_EXAMPLE_CONTEXT_TYPES: readonly ExpressionExampleOption[] = [
  { value: "post", label: "Post", description: "A standalone published piece of content." },
  { value: "reply", label: "Reply", description: "A response to someone else's content." },
  { value: "comment", label: "Comment", description: "A short comment on a thread or post." },
  { value: "message", label: "Message", description: "A direct or one-to-one message." },
  { value: "caption", label: "Caption", description: "Copy that accompanies an image or video." },
  { value: "description", label: "Description", description: "Descriptive copy, e.g. a video or product description." },
  { value: "thread", label: "Thread", description: "A multi-part sequence of connected posts." },
];

export const EXPRESSION_EXAMPLE_PLATFORM_VALUES: readonly string[] =
  EXPRESSION_EXAMPLE_PLATFORMS.map((p) => p.value);

export const EXPRESSION_EXAMPLE_CONTEXT_TYPE_VALUES: readonly string[] =
  EXPRESSION_EXAMPLE_CONTEXT_TYPES.map((c) => c.value);
