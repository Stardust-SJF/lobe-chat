import type { HumanInterventionConfig, HumanInterventionPolicy } from '@lobechat/types';

import { DEFAULT_SECURITY_BLACKLIST } from '../audit/defaultSecurityBlacklist';
import { InterventionChecker } from './InterventionChecker';

const matchesSecurityBlacklist = (policy: HumanInterventionPolicy, toolArgs: object) =>
  InterventionChecker.checkSecurityBlacklist(
    DEFAULT_SECURITY_BLACKLIST.filter((rule) => (rule.policy ?? 'always') === policy),
    toolArgs,
  ).blocked;

const isDynamicConfig = (config: unknown) =>
  !!config && typeof config === 'object' && !Array.isArray(config) && 'dynamic' in config;

/**
 * Whether a view's call runs at once or asks first: the same decision, in the
 * same order, as the conversation's approval gate
 * (`GeneralChatAgent.checkInterventionNeeded`), under the user's approval mode
 * and allow-list.
 */
export const resolveAppToolCallPolicy = ({
  allowList,
  approvalMode,
  intervention,
  toolArgs,
  toolKey,
}: {
  allowList: string[];
  approvalMode: string;
  /** The tool's own `humanIntervention`; undefined when it sets none. */
  intervention: unknown;
  toolArgs: Record<string, unknown>;
  /** `identifier/apiName`, the allow-list entry. */
  toolKey: string;
}): 'allow' | 'confirm' => {
  if (matchesSecurityBlacklist('always', toolArgs)) return 'confirm';

  // A dynamic policy needs a resolver the client doesn't have: MCP tools never
  // declare one, so treat it as asking unless the user waived approval.
  const policy = isDynamicConfig(intervention)
    ? 'required'
    : InterventionChecker.shouldIntervene({
        config: intervention as HumanInterventionConfig | undefined,
        // The security pass already ran above, split by policy like the runtime's audits
        securityBlacklist: [],
        toolArgs,
      });
  if (policy === 'always') return 'confirm';

  if (approvalMode === 'auto-run' || approvalMode === 'headless') return 'allow';
  if (matchesSecurityBlacklist('required', toolArgs)) return 'confirm';
  if (allowList.includes(toolKey)) return 'allow';
  if (approvalMode === 'allow-list') return 'confirm';

  return policy === 'never' ? 'allow' : 'confirm';
};
