export const EMAIL_SPAM_RULE_KINDS = ["address", "domain", "subject"] as const;
export type EmailSpamRuleKindName = (typeof EMAIL_SPAM_RULE_KINDS)[number];

export const EMAIL_SPAM_RULE_KIND_LABELS: Record<EmailSpamRuleKindName, string> = {
  address: "Sender address",
  domain: "Sender domain",
  subject: "Subject phrase",
};

export interface EmailSpamRuleItem {
  id: string;
  kind: EmailSpamRuleKindName;
  pattern: string;
  reason: string | null;
  source: "user" | "screening" | "agent" | "collector";
  matchCount: number;
  lastMatchedAt: string | null;
  createdAt: string;
}

export interface EmailSpamRulesPayload {
  rules: EmailSpamRuleItem[];
}

export interface EmailAccountSummary {
  id: string;
  address: string;
  label: string;
  provider: string | null;
  lastAttemptAt: string;
  lastSuccessAt: string | null;
  lastResult: "ok" | "error" | null;
  lastError: string | null;
  messageCount: number;
  storedMessageCount: number;
  coverageFrom: string | null;
  coverageTo: string | null;
  backfillComplete: boolean;
}

export interface EmailAccountsPayload {
  accounts: EmailAccountSummary[];
}
