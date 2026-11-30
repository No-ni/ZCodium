import { z } from "zod";

const DEFAULT_EVICT_AFTER_IDLE_STEPS = 6;

export const modelImagePolicySchema = z
  .object({
    imageKb: z.number().int().min(1).max(5000),
    longestEdge: z.number().int().min(64).max(4096),
    totalMb: z.number().min(0.1).max(40),
    maxImages: z.number().int().min(1).max(200),
    evictBatch: z.number().int().min(1).max(200),
    evictAfterIdleSteps: z.number().int().min(0).max(200).default(DEFAULT_EVICT_AFTER_IDLE_STEPS),
  })
  .refine((policy) => policy.imageKb * 1000 <= Math.round(policy.totalMb * 1_000_000), {
    path: ["imageKb"],
  })
  .refine((policy) => policy.evictBatch <= policy.maxImages, { path: ["evictBatch"] });

export type ModelImagePolicy = z.infer<typeof modelImagePolicySchema>;

export const DEFAULT_MODEL_IMAGE_POLICY: Readonly<ModelImagePolicy> = Object.freeze({
  imageKb: 150,
  longestEdge: 1440,
  totalMb: 2,
  maxImages: 20,
  evictBatch: 19,
  evictAfterIdleSteps: DEFAULT_EVICT_AFTER_IDLE_STEPS,
});

/** ZCode 接受单个 video 输入的全局原始字节上限。 */
export const VIDEO_INPUT_MAX_BYTES = 30 * 1024 * 1024;

export const MEDIA_BUDGET_CURRENT_IMAGE_TOO_LARGE_ERROR_CODE =
  "MEDIA_BUDGET_CURRENT_IMAGE_TOO_LARGE";
export const MEDIA_BUDGET_CURRENT_VIDEO_TOO_LARGE_ERROR_CODE =
  "MEDIA_BUDGET_CURRENT_VIDEO_TOO_LARGE";

export const MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE =
  "MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE";
