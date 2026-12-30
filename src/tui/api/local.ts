import { Agent } from '../../backend/agent/agent.js';
import {
  BackendAPI,
  SessionManagerAPI,
  ProviderAPI,
  ToolsAPI,
  ModeManagerAPI,
  MemoryAPI,
  Session,
  AgentEvent,
  AgentMode,
  ToolApprovalHandler
} from './types.js';
import { AgentEvent as BackendAgentEvent } from '../../backend/core/types.js';

export class LocalAdapter implements BackendAPI {
  private agent: Agent;
  private approvalHandler: ToolApprovalHandler | null = null;

  constructor(agent: Agent) {
    this.agent = agent;
  }

  setToolApprovalHandler(handler: ToolApprovalHandler): void {
    this.approvalHandler = handler;
  }

  async approveTool(): Promise<void> {}

  async *run(input: string): AsyncGenerator<AgentEvent, void, unknown> {
    const generator = this.agent.run(input);
    let next = generator.next();

    while (true) {
      const { done, value } = await next;
      if (done) return;

      if (value.type === 'tool_approval' && value.toolCall) {
        const approved = this.approvalHandler
          ? await this.approvalHandler(value.toolCall)
          : false;
        yield this.mapEvent({ ...value, approved, requestId: undefined });
        next = generator.next({
          type: 'tool_approval',
          toolCall: value.toolCall,
          approved,
        });
      } else {
        yield this.mapEvent(value);
        next = generator.next();
      }
    }
  }

  private mapEvent(event: BackendAgentEvent): AgentEvent {
    return {
      type: event.type as AgentEvent['type'],
      content: event.content,
      toolCall: event.toolCall,
      toolResult: event.toolResult,
      error: event.error,
      approved: event.approved,
      mode: event.mode,
      requestId: event.requestId,
    };
  }

  getSessionManager(): SessionManagerAPI {
    const sm = this.agent.getSessionManager();
    return {
      getCurrentSession: async () => sm.getCurrentSession() as Session | null,
      listSessions: async () => sm.listSessions() as Session[],
      createSession: async (name?: string) => sm.createSession(name) as Session,
      clearMessages: async () => sm.clearMessages()
    };
  }

  getProvider(): ProviderAPI {
    const p = this.agent.getProvider();
    return {
      getModel: async () => p.getModel()
    };
  }

  getTools(): ToolsAPI | null {
    const t = this.agent.getTools();
    if (!t) return null;
    return {
      autoApproveTool: async (name: string) => t.autoApproveTool(name)
    };
  }

  getModeManager(): ModeManagerAPI {
    const mm = this.agent.getModeManager();
    return {
      getCurrentMode: async () => mm.getCurrentMode() as AgentMode,
      getAvailableModes: async () => mm.getAvailableModes() as AgentMode[],
      getModeDescription: (mode: AgentMode) => mm.getModeDescription(mode),
      switchMode: async (mode: AgentMode) => mm.switchMode(mode)
    };
  }

  getId(): string {
    return this.agent.getId();
  }

  getMemory(): MemoryAPI {
    const m = this.agent.getMemory();
    return {
      saveSession: async (session: Session) => m.saveSession(session as any)
    };
  }
}