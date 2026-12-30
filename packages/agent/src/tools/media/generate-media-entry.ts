import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import { createUnboundMediaGenerationFailure } from "./media-generation-approval-runtime";

const ratios = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;
const filename = z.string().trim().min(1).max(180)
  .refine((value) => !/[\\/\0\r\n]/u.test(value), "Filename cannot contain a path or newline.")
  .optional();

const COMMON_DESCRIPTION = `For ordinary generation, omit model to use the server default. Choose an explicit model only when requested by the user or needed for specific capabilities such as reference video or lyrics. This is a paid, asynchronous media action. Nautilo validates the exact settings and obtains a current USD price before showing a Once/Deny approval; the approval says whether that amount is an exact direct quote or a marketplace estimate whose final cost can differ. Approval starts that exact request once; do not ask for a second confirmation. The result is a local generation card and Workspace receipt, not provider URLs or queue identifiers. Provider safety filters may still refuse a request; preserve the user's intent and follow the recovery shown by the card.`;

export const PrepareVideoSchema = z.object({
  action: z.literal("prepare"),
  prompt: z.string().trim().min(1).max(15_000),
  durationSeconds: z.number().int().min(4).max(30).default(10),
  aspectRatio: z.enum(ratios).default("16:9"),
  resolution: z.enum(["480p", "720p", "1080p"]).default("720p"),
  audio: z.boolean().default(true),
  filename,
}).strict();

const referencePaths = z.array(z.object({
  path: z.string().trim().min(1).max(512),
}).strict());

// Provider tool schemas must have one coherent object root. Root unions are
// flattened by providers that require object-shaped tool inputs, which makes
// mutually exclusive model branches look combinable. This envelope validates
// field types and unknown keys; the media approval contract retains exact
// model-specific cross-field validation before quote or spend.
export const GenerateVideoSchema = z.object({
  action: z.enum(["generate", "prepare"]).default("generate")
    .describe('Use "generate" for ordinary paid video generation. Use "prepare" only for the no-spend Advanced reference workcard, without model or reference fields.'),
  model: z.enum([
    "seedance-2-5-text-to-video-basic",
    "seedance-2-5-reference-to-video-basic",
    "minimax-h3-enhanced-text-to-video",
  ]).optional().describe("Use seedance-2-5-reference-to-video-basic for Workspace references and seedance-2-5-text-to-video-basic for Seedance without references. Omit for the server default."),
  prompt: z.string().trim().min(1).max(15_000),
  durationSeconds: z.number().int().optional(),
  aspectRatio: z.enum(ratios).optional()
    .describe('Seedance supports "4:3" with "1080p". Preserve the requested ratio.'),
  resolution: z.enum(["480p", "720p", "1080p", "768P", "2K"]).optional()
    .describe('Seedance text and reference videos accept 480p, 720p and 1080p. 720p is the default. Use "1080p" for Full HD. MiniMax H3 accepts 768P or 2K.'),
  audio: z.boolean().optional().describe("Seedance only; MiniMax H3 manages audio."),
  referenceImages: referencePaths.max(30).optional()
    .describe("Seedance reference execution only. For prepare, add images in the opened workcard instead."),
  referenceVideos: referencePaths.max(10).optional()
    .describe("Seedance reference execution only. For prepare, add videos in the opened workcard instead."),
  referenceAudios: referencePaths.max(10).optional()
    .describe("Seedance reference execution only. Ordered MP3/WAV audio donors; for prepare, add audio in the opened workcard instead."),
  filename,
}).strict();

export const GenerateMusicSchema = z.object({
  model: z.enum(["sonilo-v1-1-music", "minimax-music-v26"]).optional()
    .describe('Omit to use the server default. For instrumental MiniMax, set model="minimax-music-v26" and forceInstrumental=true, then omit durationSeconds and lyrics. Sonilo is duration-controlled and always instrumental.'),
  prompt: z.string().trim().min(1).max(4_096),
  durationSeconds: z.number().int().nullable().optional().describe('Sonilo only. For model="minimax-music-v26", omit this key or send null; MiniMax Music rejects every numeric duration.'),
  lyrics: z.string().nullable().optional().describe('MiniMax vocal output only. Omit this key or send null when forceInstrumental=true and for Sonilo.'),
  forceInstrumental: z.boolean().optional().describe('MiniMax Music only. Set true for instrumental MiniMax output and omit lyrics; Sonilo is always instrumental.'),
  filename,
}).strict();

function invalidVideoPreparation(message: string) {
  return JSON.stringify(createUnboundMediaGenerationFailure({
    toolName: "generate_video",
    code: "MEDIA_GENERATION_INVALID_REQUEST",
    message: `${message} No generation was started.`,
  }));
}

export function createGenerateVideoTool() {
  return new DynamicStructuredTool({
    name: "generate_video",
    description: `Seedance 2.5 text and reference videos support 1080p, including 4:3. Use resolution="1080p" for Full HD and aspectRatio="4:3" when requested. 720p is the default. Never silently lower the requested resolution. For multiple videos, request one clip at a time. Send each paid action="generate" alone, wait for its Once/Deny decision and submission result, then continue with the next requested clip after successful submission. Stop on denial. Use action="prepare" only when the user wants the Advanced/reference workcard. That no-spend call uses a useful editable prompt draft and settings without model or reference fields, then opens a workcard where the user uploads/selects, orders, and removes reference media. Never require a pre-focused file and never ask the user to type a path. When the workcard continues, call this same tool with action="generate", the completed Seedance reference model request, and authoritative ordered Workspace paths; that execution enters price-bound Once/Deny approval. Prefer Seedance 2.5 for general/latest generation; use MiniMax H3 when its 2K tier or different rendering character materially fits the request. Honor an explicit model choice; when the tradeoff matters and the user did not choose, ask. Seedance 2.5 supports 4–30 seconds, 480p/720p/1080p, and configurable audio. Reference execution accepts up to 30 ordered Workspace images, 10 videos, and 10 MP3/WAV audio donors. Each audio/video donor must be 2–30 seconds and each kind may total at most 30 seconds; at least one image or video is still required. <Image 1>, <Video 1>, and <Audio 1> map to the first item of their ordered fields. Public Seedance may reject person-bearing reference media. MiniMax H3 supports 5–15 seconds, 768P/2K, with provider-managed audio. ${COMMON_DESCRIPTION}`,
    schema: GenerateVideoSchema,
    // InvocationService intercepts this name and executes only the exact
    // checkpoint-prepared approval. A direct call has no paid authority.
    func: (args) => {
      if ("action" in args && args.action === "prepare") {
        if (args.model !== undefined || args.referenceImages !== undefined || args.referenceVideos !== undefined || args.referenceAudios !== undefined) {
          return Promise.resolve(invalidVideoPreparation(
            'Advanced video preparation cannot include a generation model or reference paths. Call action="prepare" with prompt and settings only, then add references in the workcard.',
          ));
        }
        const prepared = PrepareVideoSchema.safeParse(args);
        if (!prepared.success) {
          return Promise.resolve(invalidVideoPreparation(
            "Review the Advanced video settings and try again.",
          ));
        }
        return Promise.resolve(JSON.stringify({
          kind: "video_generation_brief",
          version: 1,
          mode: "reference",
          model: "seedance-2-5-reference-to-video-basic",
          prompt: prepared.data.prompt,
          settings: {
            durationSeconds: prepared.data.durationSeconds,
            aspectRatio: prepared.data.aspectRatio,
            resolution: prepared.data.resolution,
            audio: prepared.data.audio,
          },
          ...(prepared.data.filename ? { filename: prepared.data.filename } : {}),
        }));
      }
      return Promise.resolve(JSON.stringify(createUnboundMediaGenerationFailure({
        toolName: "generate_video",
        code: "APPROVAL_REQUIRED",
        message: "Request a fresh price approval before starting video generation.",
      })));
    },
  });
}

export function createGenerateMusicTool() {
  return new DynamicStructuredTool({
    name: "generate_music",
    description: `Generate music with a Venice-hosted generation model. Omit model to use the server's music default; specify a model when the user requests one or the required capabilities differ. Sonilo creates 1–600 seconds of instrumental music and accepts optional durationSeconds. MiniMax Music 2.6 supports a 10–300 character direction plus either lyrics or instrumental-only output, but never a numeric durationSeconds. For instrumental MiniMax, send model="minimax-music-v26", prompt, and forceInstrumental=true; omit durationSeconds and lyrics or send them as null. ${COMMON_DESCRIPTION}`,
    schema: GenerateMusicSchema,
    // InvocationService intercepts this name and executes only the exact
    // checkpoint-prepared approval. A direct call has no paid authority.
    func: () => Promise.resolve(JSON.stringify(createUnboundMediaGenerationFailure({
      toolName: "generate_music",
      code: "APPROVAL_REQUIRED",
      message: "Request a fresh price approval before starting music generation.",
    }))),
  });
}
