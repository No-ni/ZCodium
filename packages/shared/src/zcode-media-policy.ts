import { z } from "zod";

export const modelImagePolicySchema = z
  .object({
    imageKb: z.number().int().min(1).max(5000),
    longestEdge: z.number().int().min(64).max(4096),
    totalMb: z.number().min(0.1).max(40),
    maxImages: z.number().int().min(1).max(200),
    evictBatch: z.number().int().min(1).max(200),
  })
  .refine((policy) => policy.imageKb * 1000 <= Math.round(policy.totalMb * 1_000_000), {
    path: ["imageKb"],
  })
  .refine((policy) => policy.evictBatch <= policy.maxImages, { path: ["evictBatch"] });

export type ModelImagePolicy = z.infer<typeof modelImagePolicySchema>;

export const DEFAULT_MODEL_IMAGE_POLICY: Readonly<ModelImagePolicy> = Object.freeze({
  imageKb: 150,
  longestEdge: 1440,
  totalMb: 3,
  maxImages: 20,
  evictBatch: 15,
});

/** ZCode 接受单个 video 输入的全局原始字节上限。 */
export const VIDEO_INPUT_MAX_BYTES = 30 * 1024 * 1024;

export const MEDIA_BUDGET_CURRENT_IMAGE_TOO_LARGE_ERROR_CODE =
  "MEDIA_BUDGET_CURRENT_IMAGE_TOO_LARGE";
export const MEDIA_BUDGET_CURRENT_VIDEO_TOO_LARGE_ERROR_CODE =
  "MEDIA_BUDGET_CURRENT_VIDEO_TOO_LARGE";

export const MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE =
  "MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE";
