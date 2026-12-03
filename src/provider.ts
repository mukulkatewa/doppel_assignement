/**
 * Notification providers. In production each channel is a real vendor:
 *   push -> FCM/APNs, whatsapp -> Meta Cloud API / Gupshup, sms -> MSG91 (DLT), email -> SES.
 * The worker only knows this interface, so vendors can be swapped or failed over.
 */
export interface Message {
  channel: string;
  userId: string;
  phone: string;
  text: string;
}

export class ProviderError extends Error {
  /** transient = worth retrying (timeouts, 429, 5xx). permanent = bad token, blocked number... */
  constructor(message: string, public transient: boolean) {
    super(message);
  }
}

export interface Provider {
  send(msg: Message): Promise<void>;
}

/** Local/dev provider: logs the message. FAIL_RATE env simulates flaky vendors. */
export class ConsoleProvider implements Provider {
  constructor(private failRate = Number(process.env.FAIL_RATE ?? 0)) {}
  async send(msg: Message) {
    if (Math.random() < this.failRate) throw new ProviderError(`${msg.channel} vendor timeout (simulated)`, true);
    console.log(`[${msg.channel}] -> ${msg.phone}: ${msg.text}`);
  }
}
