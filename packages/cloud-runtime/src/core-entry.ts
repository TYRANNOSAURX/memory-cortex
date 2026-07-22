import { DurableObject } from "cloudflare:workers";
import type { DurableObjectBaseConstructor } from "@memory-cortex/adapters-cloudflare";

import {
  createBudgetDurableObjectClass,
  parseCloudBudgetLimits,
} from "./budget.js";
import coreWorker, { type CoreWorkerEnvironment } from "./core-worker.js";
import { createHookSessionDurableObjectClass } from "./hook-runtime.js";
import {
  createMcpSessionDurableObjectClass,
  createSpaceWriterDurableObjectClass,
} from "./runtime-objects.js";

const Base =
  DurableObject as unknown as DurableObjectBaseConstructor<CoreWorkerEnvironment>;

const McpSession = createMcpSessionDurableObjectClass(Base);
const HookSession = createHookSessionDurableObjectClass(Base);
const SpaceWriter = createSpaceWriterDurableObjectClass(Base);
const SpaceBudget = createBudgetDurableObjectClass(Base, (environment) =>
  parseCloudBudgetLimits(environment),
);

export class MemoryCortexMcpSession extends McpSession {}
export class MemoryCortexHookSession extends HookSession {}
export class MemoryCortexSpaceWriter extends SpaceWriter {}
export class MemoryCortexSpaceBudget extends SpaceBudget {}

export default coreWorker;
