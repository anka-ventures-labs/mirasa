export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  idempotencyKey?: string;
}

export interface MailSendResult {
  ok: boolean;
  provider: "resend" | "stub";
  providerMessageId?: string;
  error?: string;
  retryable?: boolean;
}

export interface MailPort {
  send(message: MailMessage): Promise<MailSendResult>;
}
