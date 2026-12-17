export type CommonEventTerms = {
  version: string;
  participationTerms: string;
};

export type EventTermsCatalog = {
  commonEventTerms: () => CommonEventTerms | undefined;
  initialSettings: (input: {
    hostingWindow: { starts_at: string; ends_at: string };
    venue: string;
    contact: Record<string, string>;
  }) => Record<string, unknown> | undefined;
};

// 同じ版の本文は変更せず、変更時は新しい版を追加する。
const commonEventTermsV1: CommonEventTerms = Object.freeze({
  version: '1',
  participationTerms: [
    '1. 参加者は、イベント主催者が定める開催概要および参加条件を確認したうえで参加するものとします。',
    '2. 参加者は、FesPayを利用する際、他者のアカウントの不正利用、なりすまし、その他の不正行為を行わないものとします。',
    '3. チャージ、決済、払戻し、残高の譲渡および失効については、各イベントに設定された利用条件に従うものとします。',
    '4. 商品の購入および注文については、イベントおよび各店舗が定める受付条件に従うものとします。',
    '5. イベントの開催期間、各機能の受付期間および利用可能な機能については、イベント案内に表示された情報を確認するものとします。',
  ].join('\n\n'),
});

export function getActiveCommonEventTerms(): CommonEventTerms {
  return commonEventTermsV1;
}

function plusTwoHours(value: string): string {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d{1,6})?Z$/.exec(value);
  if (!match) throw new TypeError('Expected normalized UTC timestamp');
  const wholeSeconds = new Date(`${match[1]}Z`).getTime();
  return `${new Date(wholeSeconds + 2 * 60 * 60 * 1000).toISOString().slice(0, 19)}${match[2] ?? ''}Z`;
}

export function getApprovedInitialEventSettings(input: {
  hostingWindow: { starts_at: string; ends_at: string };
  venue: string;
  contact: Record<string, string>;
}): Record<string, unknown> {
  const refundWindow = {
    starts_at: input.hostingWindow.starts_at,
    ends_at: plusTwoHours(input.hostingWindow.ends_at),
  };
  return {
    charge_window: input.hostingWindow,
    payment_window: input.hostingWindow,
    transfer_window: input.hostingWindow,
    transfer_enabled: false,
    cash_refund_enabled: true,
    cash_refund_window: refundWindow,
    cash_refund_location: input.venue,
    cash_refund_contact: input.contact,
    expiration_at: null,
    expiration_terms: '',
    features: {
      amount_input: 'REQUIRED',
      payment_a: 'REQUIRED',
      payment_b: 'REQUIRED',
      fixed_qr: 'PROHIBITED',
      products: 'PROHIBITED',
      inventory: 'PROHIBITED',
      orders: 'PROHIBITED',
      mobile_orders: 'PROHIBITED',
    },
    mobile_orders_enabled: false,
    settlement_cash_refund_window: refundWindow,
    settlement_cash_refund_location: input.venue,
    settlement_cash_refund_contact: input.contact,
  };
}

export const eventTermsCatalog: EventTermsCatalog = {
  commonEventTerms: getActiveCommonEventTerms,
  initialSettings: getApprovedInitialEventSettings,
};
