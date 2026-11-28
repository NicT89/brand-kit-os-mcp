/**
 * Native Apify social scraping adapters.
 *
 * One registry entry per platform describes:
 *  - which Apify actor runs a profile scrape vs a posts scrape
 *  - how to build the actor input from a public profile URL
 *  - how to normalize the actor's dataset items into our own shapes
 *    (`social_profiles` columns and `social_posts` rows)
 *
 * This replaces the previous n8n webhook proxy: every platform now goes through
 * Apify directly, so there is one code path, one secret, and one failure mode.
 *
 * Actor ids can be overridden per platform with an env var (e.g.
 * `APIFY_ACTOR_LINKEDIN`) so a swapped-out actor never requires a code change.
 */

export const SOCIAL_PLATFORMS = [
  "instagram",
  "linkedin",
  "facebook",
  "tiktok",
  "youtube",
  "twitter",
] as const;

export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];
export type SocialScrapeKind = "profile" | "posts" | "comments";

export interface NormalizedPost {
  external_id: string;
  post_url: string | null;
  posted_at: string | null;
  caption: string | null;
  post_type: string | null;
  hashtags: string[];
  mentions: string[];
  metrics: Record<string, number>;
  media_urls: string[];
}

export interface NormalizedComment {
  external_id: string | null;
  author: string | null;
  author_url: string | null;
  text: string | null;
  posted_at: string | null;
  likes: number | null;
}

export interface SocialAdapter {
  platform: SocialPlatform;
  /** Default Apify actor for each scrape kind. */
  actors: Partial<Record<SocialScrapeKind, string>>;
  /** Extract the handle/slug from a public profile URL. */
  handleFromUrl: (url: string) => string | null;
  buildInput: (params: {
    url: string;
    handle: string | null;
    kind: SocialScrapeKind;
    resultsLimit: number;
  }) => Record<string, unknown>;
  /**
   * Maps one dataset item onto `social_profiles` columns. `ctx.url` lets an
   * adapter branch on the kind of page that was scraped (a LinkedIn company
   * page returns a completely different payload than a person profile).
   */
  normalizeProfile: (
    item: Record<string, unknown>,
    ctx?: { url?: string | null; profileType?: string | null },
  ) => Record<string, unknown>;
  normalizePost: (item: Record<string, unknown>) => NormalizedPost | null;
  /**
   * Some actors return each post's comments inline (LinkedIn's
   * harvestapi~linkedin-profile-posts does), so we store them with the post and
   * never charge for a second run.
   */
  extractComments?: (item: Record<string, unknown>) => NormalizedComment[];
}

// ---------------------------------------------------------------- utilities

function str(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number") return String(value);
  return null;
}

function num(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Number(value.replace(/[,\s]/g, "")) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : undefined;
}

function iso(value: unknown): string | null {
  const raw = str(value);
  if (!raw) return null;
  const asNumber = Number(raw);
  const date = Number.isFinite(asNumber) && raw.length >= 10 && !raw.includes("-")
    ? new Date(asNumber * (raw.length > 10 ? 1 : 1000))
    : new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function firstString(item: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = str(item[key]);
    if (value) return value;
  }
  return null;
}

function metricsFrom(item: Record<string, unknown>, map: Record<string, string[]>): Record<string, number> {
  const metrics: Record<string, number> = {};
  for (const [target, keys] of Object.entries(map)) {
    for (const key of keys) {
      const value = num(item[key]);
      if (value !== undefined) {
        metrics[target] = value;
        break;
      }
    }
  }
  return metrics;
}

function tokensFrom(text: string | null, prefix: "#" | "@"): string[] {
  if (!text) return [];
  const pattern = prefix === "#" ? /#([\p{L}\p{N}_]+)/gu : /@([\p{L}\p{N}_.]+)/gu;
  return Array.from(new Set(Array.from(text.matchAll(pattern)).map((m) => m[1].toLowerCase())));
}

function mediaFrom(item: Record<string, unknown>): string[] {
  const candidates: unknown[] = [
    item.displayUrl,
    item.imageUrl,
    item.thumbnailUrl,
    item.videoUrl,
    item.coverUrl,
    item.thumbnail,
  ];
  const arrays = [item.images, item.mediaUrls, item.videos].filter(Array.isArray) as unknown[][];
  for (const arr of arrays) candidates.push(...arr);
  return Array.from(
    new Set(
      candidates
        .map((c) => (typeof c === "string" ? c : typeof c === "object" && c ? str((c as Record<string, unknown>).url) : null))
        .filter((c): c is string => !!c && c.startsWith("http")),
    ),
  ).slice(0, 4);
}

/** Generic post normalizer — every platform's dataset uses some subset of these keys. */
function genericPost(item: Record<string, unknown>, postType?: string): NormalizedPost | null {
  const externalId = firstString(item, [
    "id",
    "postId",
    "shortCode",
    "shortcode",
    "videoId",
    "tweetId",
    "url",
  ]);
  if (!externalId) return null;

  const caption = firstString(item, ["caption", "text", "title", "description", "message", "content"]);

  return {
    external_id: externalId,
    post_url: firstString(item, ["url", "postUrl", "link", "webVideoUrl", "permalink"]),
    posted_at: iso(item.timestamp ?? item.createdAt ?? item.publishedAt ?? item.date ?? item.time),
    caption,
    post_type: postType ?? firstString(item, ["type", "productType", "mediaType"]),
    hashtags: Array.isArray(item.hashtags)
      ? (item.hashtags as unknown[]).map((h) => String(h).replace(/^#/, "").toLowerCase())
      : tokensFrom(caption, "#"),
    mentions: Array.isArray(item.mentions)
      ? (item.mentions as unknown[]).map((m) => String(m).replace(/^@/, "").toLowerCase())
      : tokensFrom(caption, "@"),
    metrics: metricsFrom(item, {
      likes: ["likesCount", "likes", "diggCount", "favoriteCount", "reactionsCount"],
      comments: ["commentsCount", "comments", "commentCount", "replyCount"],
      shares: ["sharesCount", "shares", "shareCount", "retweetCount"],
      views: ["videoViewCount", "viewCount", "playCount", "views"],
    }),
    media_urls: mediaFrom(item),
  };
}

/** Pulls inline comments out of a post item, whatever the actor calls them. */
function genericComments(item: Record<string, unknown>): NormalizedComment[] {
  const raw = [item.comments, item.postComments, item.topComments].find(Array.isArray) as
    | unknown[]
    | undefined;
  if (!raw) return [];
  return raw
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object")
    .map((entry) => {
      const author = (entry.author ?? entry.commenter ?? {}) as Record<string, unknown>;
      return {
        external_id: firstString(entry, ["id", "commentId", "urn"]),
        author:
          firstString(entry, ["authorName", "commenterName", "name"]) ??
          firstString(author, ["name", "fullName", "title"]),
        author_url:
          firstString(entry, ["authorUrl", "profileUrl"]) ?? firstString(author, ["linkedinUrl", "url"]),
        text: firstString(entry, ["text", "comment", "commentText", "body"]),
        posted_at: iso(entry.createdAt ?? entry.postedAt ?? entry.date ?? entry.time),
        likes: num(entry.likesCount ?? entry.reactionsCount ?? entry.likes) ?? null,
      };
    })
    .filter((comment) => !!comment.text);
}

function handleFrom(pattern: RegExp) {
  return (url: string): string | null => {
    const match = url.match(pattern);
    return match?.[1] ? match[1].replace(/^@/, "").replace(/\/$/, "") : null;
  };
}

// ---------------------------------------------------------------- adapters

const instagram: SocialAdapter = {
  platform: "instagram",
  actors: { profile: "apify~instagram-profile-scraper", posts: "apify~instagram-scraper" },
  handleFromUrl: handleFrom(/instagram\.com\/([^/?#]+)/i),
  buildInput: ({ handle, url, kind, resultsLimit }) =>
    kind === "posts"
      ? {
          directUrls: [url],
          resultsType: "posts",
          resultsLimit,
          addParentData: false,
        }
      : { usernames: handle ? [handle] : [], resultsLimit: 1, resultsType: "details", addParentData: false },
  normalizeProfile: (item) => ({
    username: firstString(item, ["username", "userName"]),
    biography: firstString(item, ["biography", "bio"]),
    followers: num(item.followersCount),
    following_count: num(item.followsCount ?? item.followingCount),
    posts_count: num(item.postsCount),
    verified: item.verified === true || item.isVerified === true,
    profile_image_url: firstString(item, ["profilePicUrlHD", "profilePicUrl"]),
    company_website: firstString(item, ["externalUrl", "website"]),
  }),
  normalizePost: (item) => genericPost(item),
};

/**
 * `harvestapi~linkedin-profile-posts` nests the post date under `postedAt` and
 * the counters under `engagement`, so the generic flat-key normalizer sees an
 * empty post. Flatten those first, then fall back to the generic mapper.
 */
function normalizeLinkedInPost(item: Record<string, unknown>): NormalizedPost | null {
  const postedAt = (item.postedAt ?? null) as Record<string, unknown> | null;
  const engagement = (item.engagement ?? item.socialContent ?? null) as Record<string, unknown> | null;
  const images = [item.postImages, item.images, item.media].find(Array.isArray) as unknown[] | undefined;

  const flattened: Record<string, unknown> = {
    ...item,
    url: firstString(item, ["linkedinUrl", "url", "postUrl", "permalink"]),
    text: firstString(item, ["content", "text", "postText", "description"]),
    timestamp: postedAt
      ? (postedAt.timestamp ?? postedAt.date ?? postedAt.postedAgo)
      : (item.timestamp ?? item.postedAtISO ?? item.date),
    likesCount: engagement ? num(engagement.likes ?? engagement.reactions) : num(item.likesCount),
    commentsCount: engagement ? num(engagement.comments) : num(item.commentsCount),
    sharesCount: engagement ? num(engagement.shares ?? engagement.reposts) : num(item.sharesCount),
    images: images
      ?.map((entry) =>
        typeof entry === "string" ? entry : entry && typeof entry === "object" ? str((entry as Record<string, unknown>).url) : null,
      )
      .filter((entry): entry is string => !!entry),
  };

  return genericPost(flattened, firstString(item, ["type", "postType"]) ?? "linkedin_post");
}

/** LinkedIn company pages need a different profile actor than person profiles. */
export const LINKEDIN_COMPANY_PROFILE_ACTOR = "dev_fusion~linkedin-company-scraper";
export const isLinkedInCompanyUrl = (url: string) => /linkedin\.com\/(company|school)\//i.test(url);

/** A company payload is recognisable by its own keys, not just by the URL. */
function looksLikeLinkedInCompany(item: Record<string, unknown>): boolean {
  return (
    item.universalName !== undefined ||
    item.companyId !== undefined ||
    item.employeeCount !== undefined ||
    item.employeeCountRange !== undefined
  );
}

/** `dev_fusion~linkedin-company-scraper` payload -> `social_profiles` columns. */
function normalizeLinkedInCompany(item: Record<string, unknown>): Record<string, unknown> {
  const headquarter = (item.headquarter ?? null) as Record<string, unknown> | null;
  const range = (item.employeeCountRange ?? null) as Record<string, unknown> | null;
  const cta = (item.callToAction ?? null) as Record<string, unknown> | null;
  const founded = (item.foundedOn ?? null) as Record<string, unknown> | number | null;

  const headquartersLabel = headquarter
    ? [headquarter.city, headquarter.geographicArea, headquarter.country]
        .map((part) => str(part))
        .filter((part): part is string => !!part)
        .join(", ") || null
    : null;

  const rangeLabel = range
    ? [num(range.start), num(range.end)].every((value) => value !== undefined)
      ? `${num(range.start)}-${num(range.end)} employees`
      : null
    : null;

  return {
    company_name: firstString(item, ["companyName", "name"]),
    tagline: firstString(item, ["tagline"]),
    about: firstString(item, ["description", "about"]),
    industry: firstString(item, ["industry", "industryV2Taxonomy"]),
    followers: num(item.followerCount ?? item.followers),
    employee_count: num(item.employeeCount),
    employee_count_range: rangeLabel,
    headquarters: headquartersLabel,
    locations: Array.isArray(item.locations) && item.locations.length ? item.locations : undefined,
    specialities: Array.isArray(item.specialities) && item.specialities.length ? item.specialities : undefined,
    founded_year:
      typeof founded === "number"
        ? founded
        : founded && typeof founded === "object"
          ? num((founded as Record<string, unknown>).year)
          : undefined,
    company_id: firstString(item, ["companyId"]),
    universal_name: firstString(item, ["universalName"]),
    similar_organizations:
      Array.isArray(item.similarOrganizations) && item.similarOrganizations.length
        ? item.similarOrganizations
        : undefined,
    company_website: firstString(item, ["websiteUrl", "website"]) ?? (cta ? str(cta.url) : null),
    external_url: firstString(item, ["websiteUrl", "website"]),
    profile_image_url: firstString(item, ["logoResolutionResult", "logoUrl", "logo"]),
    logo_url: firstString(item, ["logoResolutionResult", "logoUrl", "logo"]),
    banner_url: firstString(item, ["originalCoverImage", "croppedCoverImage"]),
  };
}

/** `dev_fusion~linkedin-profile-scraper` payload -> `social_profiles` columns. */
function normalizeLinkedInPerson(item: Record<string, unknown>): Record<string, unknown> {
  return {
    first_name: firstString(item, ["firstName", "first_name"]),
    last_name: firstString(item, ["lastName", "last_name"]),
    headline: firstString(item, ["headline"]),
    about: firstString(item, ["about", "summary"]),
    job_title: firstString(item, ["jobTitle", "occupation"]),
    company_name: firstString(item, ["companyName", "company"]),
    company_website: firstString(item, ["companyWebsite", "website"]),
    followers: num(item.followers ?? item.followerCount),
    connections: num(item.connections),
    profile_image_url: firstString(item, ["profilePic", "profilePicture", "profilePicHighQuality"]),
  };
}

const linkedin: SocialAdapter = {
  platform: "linkedin",
  // harvestapi returns each post's comments inline, so a posts scrape also
  // fills the comments dialog with no second actor run and no extra charge.
  actors: { profile: "dev_fusion~linkedin-profile-scraper", posts: "harvestapi~linkedin-profile-posts" },
  handleFromUrl: handleFrom(/linkedin\.com\/(?:in|company|school)\/([^/?#]+)/i),
  buildInput: ({ url, handle, kind, resultsLimit }) =>
    kind === "posts"
      // harvestapi validates its input schema, so only its documented keys may
      // be sent: `targetUrls` accepts both person and company URLs, `maxPosts`
      // caps the run, and comments come back inline with each post.
      ? {
          targetUrls: [url],
          maxPosts: resultsLimit,
          postedLimit: "any",
          scrapeComments: true,
          maxComments: 10,
        }
      : isLinkedInCompanyUrl(url)
        // The company actor reads a different input key than the person actor;
        // pass the common aliases so either naming works.
        ? { profileUrls: [url], urls: [url], companyUrls: [url], identifier: [handle ?? url] }
        : { profileUrls: [url], urls: [url] },

  normalizeProfile: (item, ctx) => {
    const isCompany =
      looksLikeLinkedInCompany(item) || (!!ctx?.url && isLinkedInCompanyUrl(ctx.url));
    return isCompany ? normalizeLinkedInCompany(item) : normalizeLinkedInPerson(item);
  },
  normalizePost: (item) => normalizeLinkedInPost(item),
  extractComments: (item) => genericComments(item),
};


const facebook: SocialAdapter = {
  platform: "facebook",
  actors: { profile: "apify~facebook-pages-scraper", posts: "apify~facebook-posts-scraper" },
  handleFromUrl: handleFrom(/facebook\.com\/([^/?#]+)/i),
  buildInput: ({ url, kind, resultsLimit }) =>
    kind === "posts"
      ? { startUrls: [{ url }], resultsLimit }
      : { startUrls: [{ url }] },
  normalizeProfile: (item) => ({
    username: firstString(item, ["pageName", "username"]),
    about: firstString(item, ["intro", "about", "info"]),
    followers: num(item.followers ?? item.followersCount),
    likes_count: num(item.likes ?? item.likesCount),
    company_website: firstString(item, ["website"]),
    profile_image_url: firstString(item, ["profilePictureUrl", "profilePhoto"]),
    verified: item.isVerified === true,
  }),
  normalizePost: (item) => genericPost(item, "facebook_post"),
};

const tiktok: SocialAdapter = {
  platform: "tiktok",
  actors: { profile: "clockworks~tiktok-scraper", posts: "clockworks~tiktok-scraper" },
  handleFromUrl: handleFrom(/tiktok\.com\/@?([^/?#]+)/i),
  buildInput: ({ handle, kind, resultsLimit }) => ({
    profiles: handle ? [handle] : [],
    resultsPerPage: kind === "posts" ? resultsLimit : 1,
    shouldDownloadVideos: false,
    shouldDownloadCovers: false,
  }),
  normalizeProfile: (item) => {
    const meta = (item.authorMeta ?? item) as Record<string, unknown>;
    return {
      username: firstString(meta, ["name", "nickName", "uniqueId"]),
      biography: firstString(meta, ["signature", "biography"]),
      followers: num(meta.fans ?? meta.followers),
      following_count: num(meta.following),
      likes_count: num(meta.heart ?? meta.hearts),
      video_count: num(meta.video ?? meta.videoCount),
      verified: meta.verified === true,
      profile_image_url: firstString(meta, ["avatar", "avatarLarger"]),
    };
  },
  normalizePost: (item) => genericPost(item, "tiktok_video"),
};

const youtube: SocialAdapter = {
  platform: "youtube",
  actors: { profile: "streamers~youtube-scraper", posts: "streamers~youtube-scraper" },
  handleFromUrl: handleFrom(/youtube\.com\/(?:channel\/|c\/|user\/|@)([^/?#]+)/i),
  buildInput: ({ url, kind, resultsLimit }) => ({
    startUrls: [{ url }],
    maxResults: kind === "posts" ? resultsLimit : 1,
    maxResultsShorts: 0,
  }),
  normalizeProfile: (item) => ({
    username: firstString(item, ["channelName", "channelUsername"]),
    about: firstString(item, ["channelDescription", "description"]),
    subscriber_count: num(item.numberOfSubscribers ?? item.subscriberCount),
    video_count: num(item.channelTotalVideos ?? item.videoCount),
    view_count: num(item.channelTotalViews ?? item.viewCount),
    has_channel: true,
    profile_image_url: firstString(item, ["channelAvatarUrl", "thumbnailUrl"]),
    verified: item.isChannelVerified === true,
  }),
  normalizePost: (item) => genericPost(item, "youtube_video"),
};

const twitter: SocialAdapter = {
  platform: "twitter",
  actors: { profile: "apidojo~twitter-user-scraper", posts: "apidojo~tweet-scraper" },
  handleFromUrl: handleFrom(/(?:twitter|x)\.com\/([^/?#]+)/i),
  buildInput: ({ handle, kind, resultsLimit }) =>
    kind === "posts"
      ? { twitterHandles: handle ? [handle] : [], maxItems: resultsLimit, sort: "Latest" }
      : { twitterHandles: handle ? [handle] : [], getFollowers: false, getFollowing: false, maxItems: 1 },
  normalizeProfile: (item) => ({
    username: firstString(item, ["userName", "screen_name", "username"]),
    biography: firstString(item, ["description", "rawDescription", "bio"]),
    followers: num(item.followers ?? item.followersCount),
    following_count: num(item.following ?? item.friendsCount),
    posts_count: num(item.statusesCount ?? item.tweetsCount),
    verified: item.isVerified === true || item.verified === true,
    profile_image_url: firstString(item, ["profilePicture", "profile_image_url_https"]),
  }),
  normalizePost: (item) => genericPost(item, "tweet"),
};

const ADAPTERS: Record<SocialPlatform, SocialAdapter> = {
  instagram,
  linkedin,
  facebook,
  tiktok,
  youtube,
  twitter,
};

export function isSupportedPlatform(platform: string): platform is SocialPlatform {
  return (SOCIAL_PLATFORMS as readonly string[]).includes(platform);
}

export function getSocialAdapter(platform: string): SocialAdapter | null {
  return isSupportedPlatform(platform) ? ADAPTERS[platform] : null;
}

/** Actor id for a platform + kind, allowing an env override per platform. */
export function resolveActorId(adapter: SocialAdapter, kind: SocialScrapeKind, url?: string): string {
  if (adapter.platform === "linkedin" && kind === "profile" && url && isLinkedInCompanyUrl(url)) {
    const companyOverride = Deno.env.get("APIFY_ACTOR_LINKEDIN_COMPANY");
    return companyOverride?.trim() || LINKEDIN_COMPANY_PROFILE_ACTOR;
  }
  const override = Deno.env.get(`APIFY_ACTOR_${adapter.platform.toUpperCase()}`);
  return override?.trim() || adapter.actors[kind] || adapter.actors.posts || "";
}


/** Price per scraped item, in credits. Profile scrapes are free. */
export const SOCIAL_SCRAPE_UNIT_PRICE: Record<SocialScrapeKind, number> = {
  profile: 0,
  posts: 0.25,
  comments: 0.1,
};

/**
 * Credit cost for a scrape. Balances are whole credits, so the fractional
 * per-item price is rounded up to the next whole credit (10 posts = 3 credits).
 */
export function creditsForSocialScrape(kind: SocialScrapeKind, itemCount: number): number {
  const unitPrice = SOCIAL_SCRAPE_UNIT_PRICE[kind] ?? 0;
  if (unitPrice <= 0) return 0;
  if (!Number.isFinite(itemCount) || itemCount <= 0) return 0;
  return Math.ceil(itemCount * unitPrice);
}

/**
 * Turns an Apify HTTP failure into a message a user can act on.
 *
 * The common one is a paid/rental actor the Apify account has not accepted yet:
 * Apify answers 403 and the scrape surfaces as a bare 502, which reads as "the
 * app is broken" when the fix is one click in the Apify console. Anything we do
 * not recognise falls through to the raw provider text.
 */
export function describeApifyFailure(status: number, body: string, actorId: string): string {
  const text = body.toLowerCase();

  // Actor requiring the account owner to approve its full-access permissions.
  // Apify answers 403 with error.type "full-permission-actor-not-approved" and
  // includes the exact approval URL — surface it verbatim so the owner can act.
  if (status === 403 && text.includes("full-permission-actor-not-approved")) {
    const urlMatch = body.match(/https:\/\/console\.apify\.com\/actors\/[A-Za-z0-9]+/);
    const approvalUrl = urlMatch?.[0] ?? `https://console.apify.com/actors/${actorId}`;
    return `The Apify actor "${actorId}" needs the Apify account owner to approve its permissions before it can run. Open ${approvalUrl} in the Apify account, approve the actor, then run this scrape again.`;
  }

  if (
    status === 403 &&
    (text.includes("rent") || text.includes("not-rented") || text.includes("paid actor") ||
      text.includes("subscribe"))
  ) {
    return `The Apify actor "${actorId}" is a paid actor that has not been rented on the connected Apify account yet. Open https://console.apify.com/actors/${actorId} in that account, accept the actor's terms, then run this scrape again.`;
  }

  if (status === 401 || status === 403) {
    return `Apify rejected the request (${status}). The APIFY_API_TOKEN may be invalid, or it may not have access to the actor "${actorId}".`;
  }

  if (status === 404) {
    return `The Apify actor "${actorId}" no longer exists or is not visible to the connected account. Update the actor id (env override APIFY_ACTOR_<PLATFORM>) and try again.`;
  }

  if (status === 402 || text.includes("insufficient") || text.includes("usage limit")) {
    return "The connected Apify account is out of credit or has hit its usage limit. Top it up in the Apify console, then run this scrape again.";
  }

  if (status === 429) {
    return "Apify is rate-limiting this account right now. Wait a minute and run the scrape again.";
  }

  return `Apify request failed (${status}): ${body.slice(0, 400)}`;
}

/**
 * Some actors answer HTTP 200 but push an error object into the dataset instead
 * of real results (for example "Users on the free Apify plan can run the actor
 * through the UI and not via other methods"). Detect those so a run is reported
 * as failed rather than saved as an empty profile.
 */
export function datasetItemError(item: unknown): string | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const record = item as Record<string, unknown>;
  const message = record.error ?? record.errorMessage ?? record.errorDescription;
  if (typeof message !== "string" || !message.trim()) return null;

  const clean = message.replace(/^[^\p{L}\p{N}]+/u, "").trim();
  if (/free apify plan/i.test(clean)) {
    return `${clean} This actor cannot be run with the current Apify plan — upgrade the Apify account or point the platform's actor override at an API-runnable actor.`;
  }
  return clean;
}


