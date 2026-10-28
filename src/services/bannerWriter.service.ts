import {
  AnthropicError,
  APIConnectionError,
  APIError,
  AuthenticationError,
  RateLimitError,
} from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";

import { claudeClient, claudeConfigured, claudeModel } from "../config/claude";
import { Festival, FESTIVALS, findFestival } from "../data/festivals";
import { JwtPayload } from "../types/auth.types";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";
import logger from "../utils/logger";
import {
  BANNER_ARTS,
  BANNER_THEMES,
  BannerArt,
  BannerDesign,
  BannerTheme,
  createBannerSchema,
  GenerateBannerInput,
} from "../validators/banner.validator";

/**
 * Banner drafts written by Claude, and the festival templates they can start
 * from. A draft is never saved here: the admin app fills its form with it and
 * the admin saves it through POST or PATCH /api/banners as usual.
 */

/** The festivals with a ready-made banner each, in calendar order. */
export const listFestivals = (): Festival[] => FESTIVALS;

/** A banner as Claude wrote it: what a create takes, minus position and isActive. */
export interface BannerDraft {
  title: string;
  description?: string;
  offerText?: string;
  design: BannerDesign;
}

/** What each theme looks like, so Claude can pick one that suits the occasion. */
const THEME_HINTS: Record<BannerTheme, string> = {
  forest: "deep brand green, white text; fresh produce, everyday shopping, Eid",
  mango: "warm mango yellow, dark text; cheerful, harvest and new-year festivals",
  berry: "deep berry red-purple, white text",
  sky: "pale blue, navy text; calm, health and pharmacies",
  clay: "terracotta, white text; earthy, fish and meat, harvest feasts",
  night: "near-black with gold, white text; festivals of light, night-time celebrations",
  saffron: "saffron orange, dark text; devotional days and national holidays",
  crimson: "sindoor red, white text; Durga Puja, Kali Puja, Christmas",
  peacock: "peacock teal, white text; Janmashtami, Eid",
  rose: "soft pink, deep red text; Holi, Raksha Bandhan, gifting",
  royal: "deep purple, white text; Navratri, festive nights",
};

/** What each art draws: the big icon first, then the two small ones. */
const ART_HINTS: Record<BannerArt, string> = {
  produce: "carrot, apple, leaf",
  dairy: "milk bottle, egg, croissant",
  "fish-meat": "fish, drumstick, steak",
  snacks: "cookie, popcorn, soft drink",
  pharmacy: "pill, heartbeat, stethoscope",
  festive: "gift, sparkles, flame",
  delivery: "scooter, clock, map pin",
  shops: "shop front, basket, price tag",
  offers: "percent badge, price tag, sparkles",
  diya: "flame, sparkles, star: lamps, festivals of light",
  colours: "paint palette, droplets, sparkles: Holi",
  moon: "crescent moon, star, sparkles: Eid, full-moon days, Karva Chauth",
  harvest: "wheat, sun, sprout: harvest festivals",
  flowers: "two flowers and a leaf: flower offerings, pookalam, spring",
  puja: "bell, flower, flame: pujas and temple festivals",
  christmas: "pine tree, gift, star",
  rakhi: "hand holding a heart, gift, sparkles: festivals of siblings",
  sweets: "cake slice, candy, gift: mithai and treats",
  music: "drum, sparkles, star: Bihu, garba and dance festivals",
  sun: "sunrise, sun, water: Chhath, Sankranti",
  flag: "flag, star, sparkles: national days",
  prosperity: "coins, gem, sparkles: Dhanteras, Akshaya Tritiya",
  feather: "peacock feather, milk, sparkles: Janmashtami",
  "new-year": "party popper, sparkles, calendar: new years",
};

const SYSTEM_PROMPT = `You write home-screen banners for Local Mart, a hyperlocal shopping app based in Guwahati, Assam, India. Shoppers order groceries, fresh vegetables and fruit, fish and meat, medicines, sweets and local products from shops and farms near them, delivered to the door.

A banner has:
- title: the hook, at most 40 characters. It shows in large type, on two lines on a phone.
- description: one sentence of at most 90 characters saying what to shop for.
- offerText: a short tag of at most 24 characters, or an empty string for none.
- theme: the colours. One of:
${BANNER_THEMES.map((t) => `  - ${t}: ${THEME_HINTS[t]}`).join("\n")}
- art: the drawing beside the text, a big icon in a circle and two small ones. One of:
${BANNER_ARTS.map((a) => `  - ${a}: ${ART_HINTS[a]}`).join("\n")}

Rules:
- Put a discount, price, free delivery or any other promise in the banner only if the admin's request states it. Otherwise use a neutral tag such as "Diwali picks", or none. Never invent numbers.
- Write plain, warm English. A customary greeting for the occasion is welcome (for example "Eid Mubarak" or "Shubho Bijoya"), spelled the way people in India write it in English.
- Be accurate and respectful about religious and cultural customs: no stereotypes, no jokes at a community's expense, and don't mix up one community's festival with another's.
- Don't promote alcohol, tobacco or gambling, and don't name other companies.
- Pick the theme and art that suit the occasion and what is on offer.
- When you are given the current banner, change what the admin asks for and keep the rest.
- If the admin's request goes against these rules, follow it as far as the rules allow.`;

/** Claude's answer, as structured output. The SDK checks it against this schema. */
const draftOutput = z.object({
  title: z.string().describe("The hook, at most 40 characters"),
  description: z.string().describe("One sentence, at most 90 characters"),
  offerText: z.string().describe("A short tag, at most 24 characters, or an empty string for none"),
  theme: z.enum(BANNER_THEMES),
  art: z.enum(BANNER_ARTS),
});

/** The user turn: the occasion, the banner as it stands, and the admin's request. */
const requestText = ({ prompt, draft }: GenerateBannerInput, festival?: Festival): string => {
  const parts: string[] = [];
  if (festival) {
    parts.push(
      `Occasion: ${festival.name}, ${festival.when}, celebrated in ${festival.regions}. ` +
        `People buy: ${festival.shopping}.`,
    );
  }
  // Blank fields are left out, so Claude writes them rather than keeping them blank.
  const current = Object.fromEntries(
    Object.entries(draft ?? {}).filter(([, value]) => value !== "" && value !== undefined),
  );
  parts.push(
    Object.keys(current).length > 0
      ? `The current banner:\n${JSON.stringify(current, null, 2)}`
      : "There is no banner yet: write a new one.",
  );
  parts.push(`The admin's request:\n<request>\n${prompt}\n</request>`);
  return parts.join("\n\n");
};

/** An Anthropic SDK failure as the error the admin app sees. */
const toHttpError = (err: unknown): unknown => {
  if (err instanceof RateLimitError) {
    return ErrorResponse.unavailable("Claude is busy right now. Try again in a minute.", err);
  }
  if (err instanceof AuthenticationError) {
    logger.error(`Claude refused the server's ANTHROPIC_API_KEY: ${err.message}`);
    return ErrorResponse.unavailable("Claude refused the server's API key. Check ANTHROPIC_API_KEY.", err);
  }
  if (err instanceof APIConnectionError) {
    return ErrorResponse.unavailable("Couldn't reach Claude. Try again.", err);
  }
  if (err instanceof APIError) {
    logger.error(`Claude request failed with ${err.status}: ${err.message}`);
    return new ErrorResponse("Claude couldn't write the banner. Try again.", 502, ERROR_CODES.UNAVAILABLE, {
      cause: err,
    });
  }
  // The SDK's own errors that aren't HTTP ones: a reply that isn't the JSON asked for.
  if (err instanceof AnthropicError) {
    logger.warn(`Claude's banner reply didn't parse: ${err.message}`);
    return new ErrorResponse("Claude's reply wasn't a usable banner. Try again.", 502, ERROR_CODES.UNAVAILABLE, {
      cause: err,
    });
  }
  return err;
};

/**
 * Asks Claude for a banner from the admin's request, for a festival if one is
 * given and from the current draft if there is one. The answer goes through
 * the same rules as POST /api/banners, so the admin can always save it.
 */
export const writeBanner = async (admin: JwtPayload, input: GenerateBannerInput): Promise<BannerDraft> => {
  if (!claudeConfigured()) {
    throw ErrorResponse.unavailable(
      "Writing banners with Claude isn't set up: set ANTHROPIC_API_KEY on the server.",
    );
  }
  const festival = input.festival ? findFestival(input.festival) : undefined;

  const format = zodOutputFormat(draftOutput);
  let output: z.output<typeof draftOutput>;
  try {
    const message = await claudeClient().messages.create({
      model: claudeModel(),
      max_tokens: 1024,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: requestText(input, festival) }],
      output_config: { format },
    });
    // Checked before parsing: a refusal is prose, not the JSON asked for.
    if (message.stop_reason === "refusal") {
      throw new ErrorResponse(
        "Claude wouldn't write this banner. Try asking differently.",
        422,
        ERROR_CODES.VALIDATION_FAILED,
      );
    }
    const reply = message.content.find((block) => block.type === "text");
    // Throws an AnthropicError for a reply that isn't valid JSON or breaks the schema.
    output = format.parse(reply?.text ?? "");
  } catch (err) {
    throw toHttpError(err);
  }

  const checked = createBannerSchema.safeParse({
    title: output.title,
    description: output.description.trim() || undefined,
    offerText: output.offerText.trim() || undefined,
    design: { theme: output.theme, art: output.art },
  });
  if (!checked.success) {
    logger.warn(`Claude's banner broke the banner rules: ${checked.error.message}`);
    throw new ErrorResponse("Claude's draft didn't fit a banner. Try again.", 502, ERROR_CODES.UNAVAILABLE);
  }
  const { title, description, offerText } = checked.data;
  logger.info(`Banner drafted by Claude for admin ${admin.id}${festival ? ` (${festival.key})` : ""}`);
  return {
    title,
    ...(description ? { description } : {}),
    ...(offerText ? { offerText } : {}),
    design: { theme: output.theme, art: output.art },
  };
};
