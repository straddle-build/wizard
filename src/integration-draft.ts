import { CLIENT_LABEL, CLIENT_NAMES, type ClientName } from './clients.ts';
import { CHOICE_VALUES, type Choices, type Mode } from './receipt.ts';
import { modelMatches, type Access } from './sandbox.ts';

export const fields = ['products', 'integrationType', 'sdk', 'notificationPath', 'client', 'mode'] as const;
export type Field = typeof fields[number];
export type Answers = Choices & { client: ClientName; mode: Mode };
export const labels: Readonly<Record<Field, string>> = {
  products: 'Products', integrationType: 'Business model', sdk: 'SDK', notificationPath: 'Payment updates',
  client: 'Coding agent', mode: 'Handoff',
};
const values = { ...CHOICE_VALUES, client: CLIENT_NAMES, mode: ['manual', 'auto'] } as const;
export const names: Readonly<Record<Answers[Field], string>> = {
  charges: 'Charges', payouts: 'Payouts only', 'charges and payouts': 'Charges and payouts', 'not decided': 'Decide with my agent',
  direct: 'Direct', SaaS: 'SaaS platform', marketplace: 'Marketplace',
  TypeScript: 'TypeScript', Python: 'Python', Ruby: 'Ruby', 'C#': 'C#', Go: 'Go',
  'webhook endpoint': 'Webhook endpoint', 'FIFO endpoint': 'FIFO endpoint', 'polling endpoint': 'Polling endpoint',
  ...CLIENT_LABEL, auto: 'Launch agent', manual: 'Use existing session',
};

export interface Item { label: string; hint?: string; detail?: string; help?: string; tag?: string }

export class IntegrationDraft {
  readonly answers: { -readonly [K in keyof Answers]?: Answers[K] };
  readonly highlights: Partial<Record<Field, number>> = {};
  active: Field | 'review';
  origin?: Field | 'review';
  private detectedDirect = false;

  constructor(answers: Partial<Answers>) {
    this.answers = answers;
    this.active = this.next();
  }

  private next(): Field | 'review' {
    return fields.find((key) => !this.answers[key]) ?? 'review';
  }

  setAccess(access: Access | undefined) {
    if (this.detectedDirect && access !== 'Direct') {
      delete this.answers.integrationType;
      this.detectedDirect = false;
    }
    const model = this.answers.integrationType;
    if (access === 'Direct' && (!model || model === 'not decided')) {
      this.answers.integrationType = 'direct';
      this.detectedDirect = true;
      delete this.highlights.integrationType;
      if (this.origin === 'integrationType') this.origin = undefined;
      if (this.active === 'integrationType' && !this.back()) this.active = this.next();
    }
    if (this.active === 'review') this.active = this.next();
  }

  jump(to: Field) {
    if (this.active === to) return;
    if (to === this.origin) this.origin = undefined;
    else this.origin ??= this.active;
    this.active = to;
  }

  back() {
    if (!this.origin) return false;
    this.active = this.origin === 'review' ? this.next() : this.origin;
    this.origin = undefined;
    return true;
  }

  choose<K extends Field>(key: K, index: number) {
    const choices: readonly Answers[K][] = values[key] as readonly Answers[K][];
    const answer = choices[index];
    if (!answer) return;
    if (key === 'integrationType') this.detectedDirect = false;
    this.answers[key] = answer;
    this.highlights[key] = index;
    if (!this.back()) this.active = this.next();
  }

  summary() {
    return fields.map((key) => {
      const value = this.answers[key];
      const tag = value === 'not decided' ? 'Open' : value === 'charges and payouts' ? 'Both' : value ? names[value] : 'Choose';
      return { label: labels[key], tag };
    });
  }

  complete(): Answers | null {
    const { products, integrationType, sdk, notificationPath, client, mode } = this.answers;
    return products && integrationType && sdk && notificationPath && client && mode
      ? { products, integrationType, sdk, notificationPath, client, mode } : null;
  }

  editor(key: Field, language: string, suggested: Choices['sdk'] | undefined, installed: ReadonlySet<ClientName>, access?: Access) {
    const { products, client, sdk } = this.answers;
    const subject = products === 'charges' ? 'charge' : products === 'payouts' ? 'payout' : 'payment';
    const events = subject === 'payment' ? products === 'charges and payouts' ? 'charge.event.v1 and payout.event.v1' : 'Payment events'
      : `${subject}.created.v1 and ${subject}.event.v1`;
    const agent = client ? names[client] : 'your coding agent';
    const titles: Record<Field, string> = {
      products: 'Which payments will you support?', integrationType: 'Whose payments will you handle?',
      sdk: 'Which SDK will your app use?', notificationPath: `How will your app get ${subject} updates?`,
      client: 'Where do you want to work?', mode: `How will you use ${agent}?`,
    };
    const items = values[key].map((value): Item => {
      const label = names[value];
      switch (value) {
        case 'not decided': return { label, hint: 'Leave this open for the planning interview.', detail: 'Your agent will ask before implementing it.' };
        case 'charges': return { label, hint: 'Customer  ── payment ──▶  Business', detail: 'Collect Pay by Bank payments from customers. Your app will handle charge events.' };
        case 'payouts': return { label, hint: 'Customer  ◀── payout ───  Business', detail: `Send money${sdk && sdk !== 'not decided' ? ` with the ${sdk} SDK` : ''}. Handle payout events instead of charge events.` };
        case 'charges and payouts': return { label, hint: 'Customer  ◀────────────▶  Business', detail: 'Collect payments and send money. Plan for both charge and payout events.' };
        case 'direct': case 'SaaS': case 'marketplace': {
          const tag = access ? modelMatches(access, value) ? `${access} access` : 'Key mismatch' : undefined;
          if (value === 'direct') return { label, tag, hint: 'You handle payments for your own business.', detail: 'Your app acts on your own Straddle account.' };
          if (value === 'SaaS') return { label, tag, hint: 'You handle payments for other businesses.', detail: 'Your agent will plan how to onboard those businesses and associate payments with their accounts.' };
          return { label, tag, hint: 'You move money between parties you onboard.', detail: 'Your agent will ask which party owns each account and how funds move between them.' };
        }
        case 'webhook endpoint': return {
          label, hint: 'Straddle sends individual events to your public HTTPS endpoint.', detail: events,
          help: 'Choose a webhook if you can handle events arriving out of order. Verify each request and ignore duplicate events.',
        };
        case 'FIFO endpoint': return {
          label, hint: 'Straddle sends ordered batches to your public HTTPS endpoint.', detail: events,
          help: 'First in, first out. Straddle sends each batch in order. Store all its events before acknowledging it. A rejected batch delays later updates. If your app can’t accept inbound requests, use polling instead.',
        };
        case 'polling endpoint': return {
          label, hint: 'Your app fetches ordered batches. No public URL needed.', detail: events,
          help: 'Use polling when your app can make outbound requests but can’t receive webhooks. Commit the offset after storing a batch. Don’t poll individual payments.',
        };
        case 'claude': case 'codex': case 'cursor': return {
          label, tag: installed.has(value) ? 'On PATH' : 'Not on PATH',
          hint: installed.has(value) ? `Open ${label} here or work in an existing session.` : `Paste the handoff into an existing ${label} session.`,
          detail: 'Next, choose how to hand off your draft. Selecting an agent doesn’t launch it.',
        };
        case 'manual': return { label, hint: `Copy the handoff into your own conversation with ${agent}.`, detail: 'Wizard starts no session. When you return, it checks the files your agent saved.' };
        case 'auto': return { label, hint: `Start ${agent} in this terminal after review.`, detail: 'Exit the agent to return to Wizard. You still approve the plan and each Sandbox write.' };
        default: return {
          label, tag: value === suggested ? 'Suggested' : undefined,
          hint: value === suggested ? `Matches the ${language} project you reviewed.` : `Use the ${label} SDK for the service that handles payments.`,
          detail: 'Your agent will plan for this SDK. Nothing is installed yet.'
        };
      }
    });
    const selected = values[key].findIndex((value) => value === this.answers[key]);
    const preferred = key === 'sdk' ? values.sdk.findIndex((v) => v === suggested)
      : key === 'integrationType' && access === 'Embed' ? values.integrationType.indexOf('SaaS') : -1;
    const index = this.highlights[key] ?? (selected >= 0 ? selected : Math.max(preferred, 0));
    return { title: titles[key], items, index, selected };
  }
}
