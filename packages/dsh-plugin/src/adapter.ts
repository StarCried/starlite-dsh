import { randomUUID } from "node:crypto";
import { DshStateAggregator, type AgentRunStatus, type DshEventLike } from "./aggregator.js";
import { buildConnectionUrl, detectCompanionHost, launchWindowsPet, type WindowsCompanionHost } from "./launcher.js";
import { startStatusServer, type StatusServer } from "./server.js";
import { startCompanionReconnectWatcher, type CompanionReconnectWatcher } from "./reconnect.js";
import { DeepSeekBilling, type BillingContext } from "./billing.js";
import {QuestionBridge} from "./questions.js";
import {createDshNavigator} from "./navigation.js";
import {DshStartupError} from "./startup-error.js";
import {SessionControl} from "./session-control.js";
import {registerSessionTools} from "./session-tools.js";

type Listener = (...arguments_: unknown[]) => unknown;
type Disposer = () => void | Promise<void>;

interface LoggerLike {
  info?(message: string): void;
  warn?(message: string): void;
}

export interface CordisContextLike extends BillingContext {
  on(event: string, listener: Listener, options?: {prepend?:boolean}): unknown;
  logger?: LoggerLike;
}

export interface AdapterDependencies {
  readonly host?: () => WindowsCompanionHost | undefined;
  readonly startServer?: typeof startStatusServer;
  readonly launch?: typeof launchWindowsPet;
  readonly openBrowser?: (url:string)=>Promise<void>;
}

export async function startDshAdapter(
  context: CordisContextLike,
  dependencies: AdapterDependencies = {},
): Promise<Disposer> {
  if (!context || typeof context.on !== "function") {
    throw new DshStartupError("incompatible-api");
  }
  const host = (dependencies.host ?? detectCompanionHost)();
  if (!host) {
    throw new DshStartupError("unsupported-platform");
  }

  const navigator = createDshNavigator(context, dependencies.openBrowser);
  const aggregator = new DshStateAggregator();
  const billing = new DeepSeekBilling(context);
  const questions = new QuestionBridge(aggregator,key=>navigator.open(key),context);
  const control = new SessionControl(key => navigator.open(key));
  const instanceId = randomUUID();
  let reconnectWatcher: CompanionReconnectWatcher | undefined;
  let server: StatusServer;
  try {
    server = await (dependencies.startServer ?? startStatusServer)(aggregator, {
      billing,
      questions,
      control,
      onClientCountChange: connected => reconnectWatcher?.setConnected(connected),
    });
  }
  catch (error) {control.close(); questions.close(); billing.close(); await navigator.close(); throw error;}
  const refreshTitle=(key:unknown)=>{
    try{const service=asRecord(context.get?.("sessionTitle"));const value=typeof service?.get==="function"?asRecord(service.get.call(service,key)):undefined;
      aggregator.sessionInfo(key,typeof value?.title==="string"?value.title:undefined);
    }catch{aggregator.sessionInfo(key)}
  };
  const disposers: Disposer[] = [() => navigator.close(), registerSessionTools(context, control)];
  let approvalSequence = 0;

  try {
    subscribeRequired(context, disposers, "agent/status", (...arguments_) => {
      const payload = asRecord(arguments_[0]);
      const agent = payload?.agent;
      const status = payload?.status;
      if ((status === "idle" || status === "running") && agent) {
        refreshTitle(subjectKey(agent));
        aggregator.handleAgentStatus(subjectKey(agent), status as AgentRunStatus);
        questions.refresh();
      }
    });
    subscribeRequired(context, disposers, "agent/error", (...arguments_) => {
      const payload = asRecord(arguments_[0]);
      if (payload?.agent) {const key=subjectKey(payload.agent);control.releaseSession(key);questions.cancelSession(key);refreshTitle(key);aggregator.handleAgentError(key);}
    });
    subscribeRequired(context, disposers, "agent/assistant-stream", (...arguments_) => {
      const payload = asRecord(arguments_[0]);
      if (payload?.agent) {
        const key=subjectKey(payload.agent);refreshTitle(key);
        if(hasAssistantOutput(payload.frame))control.activity(key);
        aggregator.handleAssistantStream(key, payload.frame);
      }
    });
    subscribeRequired(context, disposers, "session/event", (...arguments_) => {
      const session = arguments_[0];
      const event = asRecord(arguments_[1]);
      if (session && typeof event?.type === "string") {
        const key=subjectKey(session);refreshTitle(key);
        // Official session/event publishes new commits, never restored seeds.
        // Retain just the owner-local sequence to reject duplicated delivery.
        if(typeof event.seq==="number"&&Number.isSafeInteger(event.seq)&&event.seq>=0){
          if(event.type==="assistant/message"&&hasAssistantMessage(event.data))control.activity(key,event.seq);
          else if(event.type==="assistant/chunk"&&hasAssistantOutput({type:"chunk",chunk:asRecord(event.data)?.chunk}))control.activity(key,event.seq);
        }
        if(event.type==="turn/end"){
          questions.cancelForeground(key);
          const reason=asRecord(asRecord(event.data)?.reason)?.kind;
          if(reason==="aborted")control.releaseSession(key,"cancelled");
          else if(reason==="error")control.releaseSession(key);
        }
        aggregator.handleSessionEvent(subjectKey(session), event as unknown as DshEventLike);
        questions.refresh();
        if (event.type === "assistant/message" || event.type === "assistant/attempt") billing.invalidate();
      }
    });
    subscribeRequired(context, disposers, "approval/request", async (...arguments_) => {
      const request = asRecord(arguments_[0]);
      const next = arguments_[1];
      if (typeof next !== "function") {
        // Do not invent a result for a changed waterfall contract. The daily
        // declaration guard should catch this before a release reaches users.
        return undefined;
      }
      if (!request?.agent) return next();
      const key = subjectKey(request.agent);
      const approvalKey = String(approvalSequence);
      approvalSequence += 1;
      aggregator.handleApprovalRequested(key, approvalKey, request.toolName);
      try {
        return await next();
      } finally {
        aggregator.handleApprovalResolved(key, approvalKey);
      }
    });
    subscribeRequired(context,disposers,"user-questions/request",(...arguments_)=>{
      const request=asRecord(arguments_[0]),next=arguments_[1];
      if(typeof next!=="function")return undefined;
      if(!request?.agent)return next();
      const key=subjectKey(request.agent);refreshTitle(key);
      return questions.ask(key,request,next as ()=>Promise<unknown>);
    },{prepend:true});
    subscribeOptional(context, disposers, "agent/disposed", (...arguments_) => {
      const payload = asRecord(arguments_[0]);
      if (payload?.agent) {const key=subjectKey(payload.agent);control.releaseSession(key);questions.cancelSession(key);aggregator.disposeSession(key);}
    });
    for (const event of ["settings/updated", "settings/document-updated", "credentials/reference-updated", "credentials/record-updated",
      "deepseek-account/signed-out", "deepseek-account/session-expired"]) {
      subscribeOptional(context, disposers, event, () => billing.invalidate(true));
    }
  } catch (error) {
    control.close();questions.close();billing.close();
    await closeAdapter(disposers, server);
    throw error;
  }

  const launchAbort = new AbortController();
  const connection = {
    port: server.port,
    token: server.token,
    instanceId,
  };
  if (!dependencies.launch && !dependencies.startServer) {
    reconnectWatcher = startCompanionReconnectWatcher({
      host,
      connectionUrl: buildConnectionUrl(connection),
    });
  }
  void (dependencies.launch ?? launchWindowsPet)(connection, {
    host,
    signal: launchAbort.signal,
    onDefaultModelFailure: () => {
      if (!launchAbort.signal.aborted) context.logger?.warn?.(
        "StarLite could not acquire the starter character. The companion will show recovery instructions; existing models are preserved.",
      );
    },
  }).catch(() => {
    if (launchAbort.signal.aborted) return;
    context.logger?.warn?.(
      "StarLite for DSH could not start the Windows companion; DSH will continue without it.",
    );
  });
  context.logger?.info?.("StarLite for DSH status bridge is ready.");

  let closed = false;
  return async () => {
    if (closed) return;
    closed = true;
    launchAbort.abort();
    reconnectWatcher?.close();
    billing.close();
    control.close();
    questions.close();
    await closeAdapter(disposers, server);
  };
}

function subscribeRequired(
  context: CordisContextLike,
  disposers: Disposer[],
  event: string,
  listener: Listener,
  options?: {prepend?:boolean},
): void {
  try {
    const result = context.on(event, listener, options);
    if (typeof result === "function") disposers.push(result as Disposer);
  } catch {
    throw new DshStartupError("incompatible-api");
  }
}

function subscribeOptional(
  context: CordisContextLike,
  disposers: Disposer[],
  event: string,
  listener: Listener,
): void {
  try {
    subscribeRequired(context, disposers, event, listener);
  } catch {
    // Older preview builds may not expose disposal. Core status events remain
    // mandatory, while a missing optional lifecycle signal must not stop DSH.
  }
}

async function closeAdapter(disposers: Disposer[], server: StatusServer): Promise<void> {
  const tasks = disposers.splice(0).reverse().map(async (dispose) => dispose());
  tasks.push(server.close());
  await Promise.allSettled(tasks);
}

function subjectKey(subject: unknown): unknown {
  const record = asRecord(subject);
  return record?.session ?? subject;
}

function hasAssistantOutput(value: unknown): boolean {
  const frame=asRecord(value);if(frame?.type!=="chunk")return false;
  const chunk=asRecord(frame.chunk);
  if(chunk?.type==="text-delta"||chunk?.type==="reasoning-delta")return nonempty(chunk.text);
  return chunk?.type==="tool-call-delta"&&(nonempty(chunk.argumentsDelta)||nonempty(chunk.name));
}
function hasAssistantMessage(value: unknown): boolean {
  const content=asRecord(asRecord(value)?.message)?.content;
  return Array.isArray(content)&&content.some(item=>{
    const block=asRecord(item);
    return (block?.type==="text"||block?.type==="reasoning")&&nonempty(block.text)||block?.type==="tool-call"&&nonempty(block.name);
  });
}
function nonempty(value: unknown): boolean {return typeof value==="string"&&value.length>0;}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
