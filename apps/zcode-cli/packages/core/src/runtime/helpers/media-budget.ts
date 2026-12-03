import { createHash } from "node:crypto";
import {
  modelDescriptorOf,
  type ImageProcessorPort,
  type ModelImageContentBlock,
} from "@zcode/contracts";
import type { ModelImagePolicy } from "@zcode/shared";
import {
  CoreErrorType,
  MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE,
  createCoreError,
  getCurrentModelInvocationContext,
  modelMessageContentToText,
  runWithModelInvocationContext,
  traceContextToLogContext,
} from "../deps.js";
import type {
  Logger,
  Model,
  ModelInputFormat,
  ModelInputMessage,
  ModelInvocationContext,
  ModelMessageContent,
  ModelMessageContentBlock,
  ModelRequest,
  TraceContext,
} from "../deps.js";
import {
  officialCuaImageRefIndexesForUnavailableMedia,
  officialCuaRasterUnavailableBlock,
} from "./official-cua-media.js";
import { findLatestRealUserMessageIndex } from "./conversation.js";
import {
  projectMessagesForInputFormat,
  type MediaCapabilityProjection,
} from "./media-capability.js";

// 独立的视频预算无法约束请求总量；所有媒体统一按编码后的体积计入 40MiB，
// 为正文等非媒体内容预留空间。单文件原始字节限制由附件输入/Read 层负责。
export const DEFAULT_MODEL_REQUEST_MEDIA_BUDGET_BYTES = 40 * 1024 * 1024;

interface MediaBlockRef {
  blockIndex: number;
  requestBytes: number;
  messageIndex: number;
  protected: boolean;
}

export interface MediaBudgetProjection {
  messages: ModelInputMessage[];
  omittedMediaCount: number;
  projectedMediaBytes: number;
  retainedMediaCount: number;
  totalMediaBytes: number;
}

type ImageProjection = { policyKey: string; block?: ModelImageContentBlock; evicted?: boolean };
export type ImageRequestHistory = Map<string, ImageProjection>;

type ImageRequestOrigins = readonly ({ time?: number } | undefined)[];

export interface ImageRequestActivity {
  seen: Set<string>;
  idleSteps: number;
  lastStepIdleSteps?: number;
}

/** 从切片前的输入识别新图；续接和全量回退使用同一快照，预检不通过不推进。 */
export function stageImageRequestStep(
  messages: ModelInputMessage[],
  origins: ImageRequestOrigins | undefined,
  activity: ImageRequestActivity,
  retryPreviousStep: boolean,
) {
  const counts = new Map<string, number>();
  const identities = new Map<string, string>();
  const newImages: string[] = [];
  for (const [messageIndex, message] of messages.entries()) {
    if (!Array.isArray(message.content)) continue;
    for (const [blockIndex, block] of message.content.entries()) {
      if (block.type !== "image") continue;
      const identity = imageRequestIdentity(block, message, origins?.[messageIndex]?.time, counts);
      identities.set(mediaKey({ messageIndex, blockIndex }), identity);
      if (!activity.seen.has(identity)) newImages.push(identity);
    }
  }
  // Core 断流恢复会重建请求，但仍是同一步；新结算的图片结果例外，照常刷新窗口。
  const previousIdleSteps = retryPreviousStep ? activity.lastStepIdleSteps ?? activity.idleSteps : activity.idleSteps;
  const idleSteps = newImages.length > 0 ? 0 : previousIdleSteps;
  let committed = false;
  return {
    identities,
    idleSteps,
    commit() {
      if (committed) return;
      committed = true;
      for (const identity of newImages) activity.seen.add(identity);
      if (!retryPreviousStep || newImages.length > 0) {
        activity.lastStepIdleSteps = idleSteps;
        if (activity.seen.size > 0) activity.idleSteps = newImages.length > 0 ? 0 : idleSteps + 1;
      }
    },
  };
}

export type ImageRequestStep = ReturnType<typeof stageImageRequestStep>;

export interface ImagePolicyRuntime {
  readonly imageProcessorPort?: ImageProcessorPort;
  readonly resolveModelImagePolicy?: () => Promise<ModelImagePolicy | undefined>;
}

export function readImagePolicyForMessages(
  runtime: ImagePolicyRuntime,
  messages: ModelInputMessage[],
): Promise<ModelImagePolicy | undefined> | undefined {
  if (!runtime.resolveModelImagePolicy || !messages.some((message) => Array.isArray(message.content) && message.content.some((block) => block.type === "image"))) return;
  return runtime.resolveModelImagePolicy();
}

/** 只投影出站图片；旧图记号归驻留 runtime，不写原附件或 UI 历史。 */
export async function projectRequestImages(
  messages: ModelInputMessage[],
  options: {
    abortSignal?: AbortSignal;
    policy: ModelImagePolicy;
    imageProcessor?: ImageProcessorPort;
    latestRealUserMessageIndex?: number;
    origins?: ImageRequestOrigins;
    state?: ImageRequestHistory;
    step?: ImageRequestStep;
  },
): Promise<{ messages: ModelInputMessage[]; commit(): void }> {
  const latestUserIndex = resolveLatestRealUserMessageIndex(messages, options.latestRealUserMessageIndex);
  const { policy, abortSignal } = options;
  const maxImageBytes = policy.imageKb * 1000;
  const maxTotalBytes = Math.round(policy.totalMb * 1_000_000);
  const policyKey = policy.imageKb + ":" + policy.longestEdge;
  const evictIdle = options.step !== undefined && policy.evictAfterIdleSteps > 0 &&
    options.step.idleSteps >= policy.evictAfterIdleSteps;
  const protectedContent = messages[latestUserIndex]?.content;
  if (Array.isArray(protectedContent)) {
    const protectedCount = protectedContent.filter((block) => block.type === "image").length;
    if (protectedCount > policy.maxImages) {
      throwCurrentAttachmentsTooLarge({ protectedCount, maxImages: policy.maxImages });
    }
  }
  const retained = new Set(collectMediaBlocks(messages, -1).map(mediaKey));
  const staged: ImageRequestHistory = new Map();
  const counts = new Map<string, number>();
  const eligible: Array<{ key: string; bytes: number; markEvicted(): void }> = [];
  let imageCount = 0;
  let imageBytes = 0;
  let protectedCount = 0;
  let protectedBytes = 0;
  const next = messages.slice();
  let changed = false;

  for (const [messageIndex, message] of messages.entries()) {
    if (!Array.isArray(message.content) || !message.content.some((block) => block.type === "image")) continue;
    const origin = options.origins?.[messageIndex];
    const isProtected = messageIndex === latestUserIndex;
    for (const [blockIndex, block] of message.content.entries()) {
      if (block.type !== "image") continue;
      abortSignal?.throwIfAborted();
      const key = mediaKey({ messageIndex, blockIndex });
      // 历史会重新克隆条目，不能用对象身份或易变的请求索引记淘汰。
      // 附件 URI、工具调用 ID 和原始数据指纹在不同请求中稳定；同源重复图片再按出现顺序区分。
      // 全量请求的媒体路径、能力投影不挪动图片索引，可重用步数预检已算的身份。
      const identity = options.step?.identities.get(key) ??
        (options.state ? imageRequestIdentity(block, message, origin?.time, counts) : undefined);
      const prior = identity === undefined ? undefined : options.state?.get(identity);
      if (!isProtected && (prior?.evicted || evictIdle)) {
        if (identity !== undefined) staged.set(identity, { evicted: true, policyKey });
        retained.delete(key);
        changed = true;
        continue;
      }
      const signed = officialCuaImageRefIndexesForUnavailableMedia(message.content, new Set([blockIndex])).size > 0;
      const blockForRequest = prior?.policyKey === policyKey && !prior.evicted
        ? prior.block && { ...block, dataUrl: prior.block.dataUrl, mediaType: prior.block.mediaType }
        : await prepareRequestImage(block, signed, maxImageBytes, policy.longestEdge, options);
      abortSignal?.throwIfAborted();
      if (identity !== undefined) staged.set(identity, { block: blockForRequest, policyKey });
      if (!blockForRequest) {
        if (isProtected) throwCurrentAttachmentsTooLarge({ imageNumber: protectedCount + 1 });
        retained.delete(key);
        changed = true;
        continue;
      }
      if (blockForRequest !== block) {
        if (next[messageIndex] === message) next[messageIndex] = { ...message, content: message.content.slice() };
        (next[messageIndex]!.content as ModelMessageContentBlock[])[blockIndex] = blockForRequest;
        changed = true;
      }
      const bytes = mediaRequestBytes(blockForRequest);
      imageCount++;
      imageBytes += bytes;
      if (isProtected) {
        protectedCount++;
        protectedBytes += bytes;
      } else {
        eligible.push({
          key, bytes,
          markEvicted: () => {
            if (identity !== undefined) staged.set(identity, { evicted: true, policyKey });
          },
        });
      }
    }
  }

  if (protectedCount > policy.maxImages || protectedBytes > maxTotalBytes) {
    throwCurrentAttachmentsTooLarge({ protectedCount, protectedBytes, maxTotalBytes, maxImages: policy.maxImages });
  }
  for (let start = 0; imageCount > policy.maxImages || imageBytes > maxTotalBytes; start += policy.evictBatch) {
    for (const item of eligible.slice(start, start + policy.evictBatch)) {
      retained.delete(item.key);
      item.markEvicted();
      imageCount--;
      imageBytes -= item.bytes;
    }
    changed = true;
  }
  const omittedIndexes = new Set<number>();
  for (const ref of collectMediaBlocks(messages, -1)) {
    if (!retained.has(mediaKey(ref))) omittedIndexes.add(ref.messageIndex);
  }
  return {
    messages: changed ? next.map((message, index) => omittedIndexes.has(index)
      ? { ...message, content: projectContent(message.content, index, retained) }
      : message) : messages,
    commit() {
      options.state?.clear();
      for (const [key, image] of staged) options.state?.set(key, image);
    },
  };
}

function imageRequestIdentity(
  block: ModelImageContentBlock,
  message: ModelInputMessage,
  originTime: number | undefined,
  counts: Map<string, number>,
): string {
  const origin = message.toolCallId ?? originTime ?? null;
  // 同一个附件 URI 也可能被新工具调用再次读取；要把新结果与旧淘汰标记分开。
  const id = block.source?.uri?.startsWith("zcode-artifact://")
    ? JSON.stringify([origin, block.source.uri])
    : JSON.stringify([
        origin,
        block.source?.id ?? null,
        createHash("sha256").update(block.dataUrl).digest("hex"),
      ]);
  const order = (counts.get(id) ?? 0) + 1;
  counts.set(id, order);
  return id + ":" + order;
}

async function prepareRequestImage(
  block: ModelImageContentBlock,
  signed: boolean,
  maxBase64Bytes: number,
  maxDimension: number,
  options: { imageProcessor?: ImageProcessorPort; abortSignal?: AbortSignal },
): Promise<ModelImageContentBlock | undefined> {
  const base64 = /^data:image\/[^;,]+;base64,([A-Za-z0-9+/=]+)$/i.exec(block.dataUrl)?.[1];
  if (!base64) return undefined;
  // 签名坐标引用和栅格是原子证据，不能发改尺寸后的栅格配旧引用。
  if (signed && base64.length > maxBase64Bytes) return undefined;
  if (!options.imageProcessor) return undefined;
  try {
    const result = await options.imageProcessor.prepareForModel({
      data: Buffer.from(base64, "base64"),
      mediaType: block.mediaType,
      maxBase64Bytes,
      maxDimension,
      maxRawBytes: Math.floor(maxBase64Bytes * 0.75),
    }, { signal: options.abortSignal });
    const encoded = Buffer.from(result.data).toString("base64");
    if (!encoded || encoded.length > maxBase64Bytes || (result.width ?? 0) > maxDimension || (result.height ?? 0) > maxDimension) return undefined;
    if (result.mediaType === "image/webp" && (result.width === undefined || result.height === undefined)) return undefined;
    if (signed) return encoded === base64 && result.mediaType === block.mediaType ? block : undefined;
    const dataUrl = "data:" + result.mediaType + ";base64," + encoded;
    return dataUrl === block.dataUrl ? block : { ...block, dataUrl, mediaType: result.mediaType };
  } catch {
    options.abortSignal?.throwIfAborted();
    return undefined;
  }
}

function throwCurrentAttachmentsTooLarge(context: Record<string, number>): never {
  const error = createCoreError(CoreErrorType.InvalidInput,
    "Current attachments exceed the image request limits. Remove, compress, or re-encode the image and try again.",
    { context: { ...context, code: MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE }, recoverable: true });
  error.code = MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE;
  throw error;
}

export interface ModelMediaPolicyProjection {
  capabilityProjection: MediaCapabilityProjection;
  mediaBudgetProjection: MediaBudgetProjection;
  messages: ModelInputMessage[];
}

export function projectMessagesForModelMediaPolicy(
  messages: ModelInputMessage[],
  inputFormat: ModelInputFormat,
  options: { latestRealUserMessageIndex?: number } = {},
): ModelMediaPolicyProjection {
  // 直接调用 Model 的辅助链路曾只补 capability、漏掉聚合预算；两阶段必须
  // 在同一个请求策略边界串联，避免新增消费者继续手工拼装而遗漏其中一半。
  const capabilityProjection = projectMessagesForInputFormat(messages, inputFormat);
  const mediaBudgetProjection = projectMessagesForMediaBudget(capabilityProjection.messages, {
    latestRealUserMessageIndex: options.latestRealUserMessageIndex,
  });
  return {
    capabilityProjection,
    mediaBudgetProjection,
    messages: mediaBudgetProjection.messages,
  };
}

/** 辅助任务同样遵守上限，但不保护历史图片，也不写主会话的淘汰状态。 */
export async function projectMessagesForAuxiliaryModelMediaPolicy(
  messages: ModelInputMessage[],
  inputFormat: ModelInputFormat,
  runtime: ImagePolicyRuntime | undefined,
  abortSignal?: AbortSignal,
): Promise<ModelMediaPolicyProjection> {
  if (!runtime?.resolveModelImagePolicy) return projectMessagesForModelMediaPolicy(messages, inputFormat);
  const capabilityProjection = projectMessagesForInputFormat(messages, inputFormat);
  const policy = await readImagePolicyForMessages(runtime, capabilityProjection.messages);
  const imageProjection = policy && await projectRequestImages(capabilityProjection.messages, {
    policy,
    imageProcessor: runtime?.imageProcessorPort,
    abortSignal,
    latestRealUserMessageIndex: -1,
  });
  const mediaBudgetProjection = projectMessagesForMediaBudget(
    imageProjection ? imageProjection.messages : capabilityProjection.messages,
  );
  return { capabilityProjection, mediaBudgetProjection, messages: mediaBudgetProjection.messages };
}

interface MediaBudgetProjectionOptions {
  latestRealUserMessageIndex?: number;
  maxMediaBytes?: number;
  preserveLatestUserMedia?: boolean;
}

export function projectMessagesForMediaBudget(
  messages: ModelInputMessage[],
  options: MediaBudgetProjectionOptions = {},
): MediaBudgetProjection {
  const maxMediaBytes = options.maxMediaBytes ?? DEFAULT_MODEL_REQUEST_MEDIA_BUDGET_BYTES;
  if (!Number.isFinite(maxMediaBytes) || maxMediaBytes < 0) {
    throw createCoreError(CoreErrorType.ConfigurationError, "Invalid model request media budget", {
      context: { maxMediaBytes },
      recoverable: true,
    });
  }
  const latestUserIndex =
    options.preserveLatestUserMedia === false
      ? -1
      : resolveLatestRealUserMessageIndex(messages, options.latestRealUserMessageIndex);
  const mediaBlocks = collectMediaBlocks(messages, latestUserIndex);
  const totalMediaBytes = sumMediaBytes(mediaBlocks);

  if (totalMediaBytes <= maxMediaBytes) {
    return {
      messages,
      omittedMediaCount: 0,
      projectedMediaBytes: totalMediaBytes,
      retainedMediaCount: mediaBlocks.length,
      totalMediaBytes,
    };
  }

  const protectedMedia = mediaBlocks.filter((block) => block.protected);
  const protectedMediaBytes = sumMediaBytes(protectedMedia);
  if (protectedMediaBytes > maxMediaBytes) {
    const errorCode = MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE;
    const error = createCoreError(
      CoreErrorType.InvalidInput,
      "Current attachments are too large to send. Remove or compress attachments and try again.",
      {
        context: { code: errorCode, maxMediaBytes, protectedMediaBytes, totalMediaBytes },
        recoverable: true,
      },
    );
    // 跨进程只传通用 INVALID_INPUT 会丢失本地化语义；请求总量错误
    // 必须使用统一附件码，避免把 PDF 或混合附件误报成图片/视频错误。
    error.code = errorCode;
    throw error;
  }

  const retainedKeys = new Set(protectedMedia.map(mediaKey));
  let remainingBytes = maxMediaBytes - protectedMediaBytes;
  const historicalMedia = mediaBlocks
    .filter((block) => !block.protected)
    .sort(
      (left, right) => right.messageIndex - left.messageIndex || right.blockIndex - left.blockIndex,
    );
  for (const media of historicalMedia) {
    if (media.requestBytes > remainingBytes) continue;
    retainedKeys.add(mediaKey(media));
    remainingBytes -= media.requestBytes;
  }

  const messagesWithBudget = messages.map((message, messageIndex) => ({
    ...message,
    content: projectContent(message.content, messageIndex, retainedKeys),
    toolCalls: message.toolCalls?.map((toolCall) => ({ ...toolCall })),
    cacheControl: message.cacheControl ? { ...message.cacheControl } : undefined,
  }));
  const retainedMediaCount = retainedKeys.size;

  return {
    messages: messagesWithBudget,
    omittedMediaCount: mediaBlocks.length - retainedMediaCount,
    projectedMediaBytes: mediaBlocks
      .filter((block) => retainedKeys.has(mediaKey(block)))
      .reduce((total, block) => total + block.requestBytes, 0),
    retainedMediaCount,
    totalMediaBytes,
  };
}

function resolveLatestRealUserMessageIndex(
  messages: ModelInputMessage[],
  latestRealUserMessageIndex: number | undefined,
): number {
  // cacheControl 现在是 provider cache marker，latest real user 身份由
  // provider projection 传入的 request-local index 承接；-1 明确表示没有真实用户，缺失时才回退到文本启发式。
  if (
    latestRealUserMessageIndex !== undefined &&
    Number.isInteger(latestRealUserMessageIndex) &&
    latestRealUserMessageIndex >= -1 &&
    latestRealUserMessageIndex < messages.length
  ) {
    return latestRealUserMessageIndex;
  }
  return findLatestRealUserMessageIndex(messages);
}

export function logMediaBudgetProjection(
  logger: Logger | undefined,
  traceContext: TraceContext,
  projection: MediaBudgetProjection,
  options: { event: string; message: string },
): void {
  if (projection.omittedMediaCount === 0) return;
  logger?.debug(options.message, {
    ...traceContextToLogContext(traceContext),
    event: options.event,
    module: "core.runtime",
    status: "completed",
    omittedMediaCount: projection.omittedMediaCount,
    projectedMediaBytes: projection.projectedMediaBytes,
    retainedMediaCount: projection.retainedMediaCount,
    totalMediaBytes: projection.totalMediaBytes,
  });
}

function collectMediaBlocks(
  messages: ModelInputMessage[],
  latestUserIndex: number,
): MediaBlockRef[] {
  const mediaBlocks: MediaBlockRef[] = [];
  messages.forEach((message, messageIndex) => {
    if (!Array.isArray(message.content)) return;
    message.content.forEach((block, blockIndex) => {
      const requestBytes = mediaRequestBytes(block);
      if (requestBytes === 0) return;
      mediaBlocks.push({
        blockIndex,
        requestBytes,
        messageIndex,
        protected: messageIndex === latestUserIndex,
      });
    });
  });
  return mediaBlocks;
}

function projectContent(
  content: ModelMessageContent,
  messageIndex: number,
  retainedKeys: Set<string>,
): ModelMessageContent {
  if (!Array.isArray(content)) return content;

  const omittedBlockIndexes = new Set<number>();
  content.forEach((block, blockIndex) => {
    if (mediaRequestBytes(block) === 0) return;
    if (!retainedKeys.has(mediaKey({ blockIndex, messageIndex }))) {
      omittedBlockIndexes.add(blockIndex);
    }
  });

  const pairedTextIndexes = officialCuaImageRefIndexesForUnavailableMedia(
    content,
    omittedBlockIndexes,
  );

  return content.map((block, blockIndex) => {
    if (pairedTextIndexes.has(blockIndex)) {
      return { type: "text", text: "" };
    }
    if (mediaRequestBytes(block) === 0) return cloneContentBlock(block);
    const key = mediaKey({ blockIndex, messageIndex });
    if (retainedKeys.has(key)) return cloneContentBlock(block);
    return pairedTextIndexes.has(blockIndex + 1)
      ? officialCuaRasterUnavailableBlock()
      : mediaOmittedTextBlock(block);
  });
}

function mediaRequestBytes(block: ModelMessageContentBlock): number {
  if (block.type === "image" || block.type === "video") {
    return Buffer.byteLength(block.dataUrl, "utf8");
  }
  if (block.type === "file" && block.dataUrl && !block.text) {
    return Buffer.byteLength(block.dataUrl, "utf8");
  }
  return 0;
}

function mediaOmittedTextBlock(block: ModelMessageContentBlock): ModelMessageContentBlock {
  const placeholder = modelMessageContentToText([block]) || "[Attached media]";
  return {
    type: "text",
    text: `${placeholder}\n[Media omitted from provider request to keep the request body under the configured media budget.]`,
  };
}

function cloneContentBlock(block: ModelMessageContentBlock): ModelMessageContentBlock {
  switch (block.type) {
    case "image":
    case "video":
    case "file":
      return { ...block, source: block.source ? { ...block.source } : undefined };
    case "text":
    case "reasoning":
    case "tool_reference":
    case "resource_link":
      return { ...block };
  }
}

function sumMediaBytes(mediaBlocks: MediaBlockRef[]): number {
  return mediaBlocks.reduce((total, block) => total + block.requestBytes, 0);
}

function mediaKey(input: Pick<MediaBlockRef, "blockIndex" | "messageIndex">): string {
  return `${input.messageIndex}:${input.blockIndex}`;
}

/**
 * 出站图片策略的单闸门投影网。
 *
 * 修复原因：图片策略此前是「每个调用点自觉投影 + 每个 runtime 工厂自觉传 resolver」的 opt-in 结构。
 * 子代理 / workflow child 漏传 resolver，MCP sampling 与 workspace 生成漏做投影，出站携带接近原图
 * 触发上游 413。调用点和工厂只会越来越多，靠记性必然复发。这里照抄准入端口与重试预算的成熟做法
 * （见 runtime-model.ts 句柄工厂注释）：全仓出站模型句柄只有 createRuntimeModel 一个工厂，
 * 本层在那里绑定一次，没有逐调用退出口。闸门放在媒体模块而不是新文件，复用既有 media-budget 投影，
 * 不新增模块边界。
 *
 * turn / compact / 目标验证在自己的边界完成完整投影并打「已结算」标记，本层见标记放行；其余一切
 * 调用由本层按辅助语义投影（能力 + 单图整形 + 字节/张数预算 + 40 MiB），不按步淘汰、不保护历史图、
 * 不推进或写入主对话淘汰状态。无 resolver 的旧 Host / 独立 CLI 不读 Host 设置，但仍由 helper 的
 * 无 resolver 分支保住能力投影 + 40 MiB 兜底，与既有行为一致。
 *
 * 标记绑定的是最终出站 `messages` 引用，而不是整个调用上下文：同一上下文里嵌套发起的另一组带图
 * 输入仍必须过网；off-peak 换票会浅拷贝请求对象但复用同一 `messages`，因此不能只比对
 * `ModelRequest` 对象身份。标记放在调用上下文本身（模块私有 Symbol，不改 contracts 类型），内层
 * 可能被延后调用（off-peak 的 streamText 要到第一次 next() 才调内层），只有调用上下文会经
 * `runWithModelInvocationContext` 的迭代器包装跨过 next() 边界，其余包装层以对象展开合并上下文，
 * Symbol 键因此一路传到内层。子代理继承父句柄时子的网在外层：子的 resolver 生效、投影后打标记，
 * 父的内层网见同一 `messages` 放行。
 */
const MEDIA_POLICY_SETTLED_MESSAGES = Symbol("mediaPolicySettledMessages");

type SettledInvocationContext = ModelInvocationContext & {
  [MEDIA_POLICY_SETTLED_MESSAGES]?: ModelInputMessage[];
};

/** 调用方在预检并提交之后标记本次最终出站输入。 */
export function markMediaPolicySettled<T extends ModelInvocationContext>(
  context: T,
  messages: ModelInputMessage[],
): T & SettledInvocationContext {
  // 每层调用保存自己的引用，嵌套请求退出后不会改变外层的标记。
  return { ...context, [MEDIA_POLICY_SETTLED_MESSAGES]: messages };
}

function isMediaPolicySettled(messages: ModelInputMessage[]): boolean {
  const current: SettledInvocationContext | undefined = getCurrentModelInvocationContext();
  return current?.[MEDIA_POLICY_SETTLED_MESSAGES] === messages;
}

export function withMediaPolicyLayer(model: Model, runtime: ImagePolicyRuntime): Model {
  const settle = async (request: ModelRequest): Promise<ModelRequest> => {
    if (isMediaPolicySettled(request.messages)) return request;
    // 复用既有辅助投影，零新增投影逻辑；无图时其内部门控不读 Host 设置，纯文本零往返。
    // 无 resolver 的旧 Host / 独立 CLI 也走这里：helper 的无 resolver 分支仍做能力投影 + 40 MiB
    // 兜底且不读 Host。此前在这里提前 return 原 model，会把该免费兜底整个跳过，memory 提取/dream
    // 在无 resolver 的 runtime 上直发原始媒体，属回归；单闸门必须对所有出站句柄成立，没有
    // 「无 resolver 就整层退出」的口子。
    const { messages } = await projectMessagesForAuxiliaryModelMediaPolicy(
      request.messages,
      model.properties.inputFormat,
      runtime,
      request.abortSignal,
    );
    return messages === request.messages ? request : { ...request, messages };
  };

  const settledContext = (messages: ModelInputMessage[]): ModelInvocationContext =>
    markMediaPolicySettled({ ...getCurrentModelInvocationContext() }, messages);

  const wrapped: Model = {
    ...modelDescriptorOf(model),
    bind(options) {
      return withMediaPolicyLayer(model.bind(options), runtime);
    },
    generateText(request) {
      // 投影是异步的，先结算再打标记进入内层，避免内层网重复投影。
      return (async () => {
        const projected = await settle(request);
        return runWithModelInvocationContext(settledContext(projected.messages), () =>
          model.generateText(projected),
        );
      })();
    },
    streamText(request) {
      const current = { ...getCurrentModelInvocationContext() };
      // Model.streamText 契约同步返回 AsyncIterable，而投影是异步的：用 async generator 承接，
      // 再由 runWithModelInvocationContext 的迭代器包装把上下文带过每次 next()。
      async function* projectedStream() {
        const projected = await settle(request);
        yield* runWithModelInvocationContext(settledContext(projected.messages), () =>
          model.streamText(projected),
        );
      }
      return runWithModelInvocationContext(current, () => projectedStream());
    },
  };
  return Object.freeze(wrapped);
}
