import { createHmac } from 'node:crypto';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Local stand-in for the Inovio gateway, for tests only. It keeps orders like the
 * real one does, so a lookup after a lost answer finds what really happened.
 */
export type StubMode =
  | 'approve'
  | 'decline'
  | 'soft'
  | 'challenge'
  /** Charged, but the answer never arrives. */
  | 'lost'
  /** The request never reached the gateway. */
  | 'down';

export interface StubOrder {
  reference: string;
  transId: string;
  amount: string;
  currency: string;
  customerId: string;
  cardId: string;
  status: 'APPROVED' | 'DECLINED' | 'REFUNDED';
  /** Cents already sent back. */
  refunded?: number;
}

export class InovioStub {
  mode: StubMode = 'approve';
  readonly orders: StubOrder[] = [];
  readonly requests: Record<string, string>[] = [];
  private server?: Server;
  private serial = 1000;
  constructor(readonly postbackSecret: string) {}

  get url() {
    const { port } = this.server?.address() as AddressInfo;
    return `http://127.0.0.1:${port}/payment`;
  }
  charges() {
    return this.orders.filter((order) => order.status !== 'DECLINED');
  }
  async start(port = 0) {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const path = new URL(request.url ?? '/', 'http://stub').pathname;
        const body = Object.fromEntries(
          new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
        );
        const answer = this.answer(path, body);
        if (!answer) return void request.socket.destroy();
        response.setHeader('Content-Type', 'application/json');
        response.setHeader('Access-Control-Allow-Origin', '*');
        response.end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) =>
      this.server?.listen(port, '127.0.0.1', resolve)
    );
  }
  async stop() {
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
  }

  private answer(path: string, body: Record<string, string>) {
    if (path.endsWith('/token_service.cfm'))
      return { TOKEN_GUID: crypto.randomUUID() };
    if (path.endsWith('/3dsrequest.cfm'))
      return {
        DDC_URL: this.url + '/ddc',
        JWT: 'stub.jwt.value',
        DDC_REFERENCEID: crypto.randomUUID(),
        PMT_BIN: '400000',
      };
    if (!path.endsWith('/pmt_service.cfm')) return {};
    this.requests.push(body);
    if (body.REQUEST_ACTION === 'CCSTATUS') {
      const order = this.orders.find(
        (item) => item.reference === body.REQUEST_REF_PO_ID_XTL
      );
      return order
        ? this.describe(order)
        : { API_ADVICE: 'Order not found', TRANS_ID: [] };
    }
    if (body.REQUEST_ACTION === 'CCCREDIT') {
      const order = this.orders.find(
        (item) => item.transId === body.REQUEST_REF_PO_ID
      );
      if (order?.status !== 'APPROVED')
        return { TRANS_STATUS_NAME: 'DECLINED', TRANS_ID: '1' };
      order.refunded =
        (order.refunded ?? 0) + Math.round(Number(body.LI_VALUE_1) * 100);
      if (order.refunded >= Math.round(Number(order.amount) * 100))
        order.status = 'REFUNDED';
      if (this.mode === 'lost') return null;
      return { TRANS_STATUS_NAME: 'APPROVED', TRANS_ID: '2' };
    }
    if (this.mode === 'down') return null;
    if (this.mode === 'challenge' && !body.REQUEST_PARES)
      return {
        TRANS_STATUS_NAME: 'PENDING',
        PROC_REDIRECT_URL: this.url + '/bank',
        P3DS_JWT: 'stub.jwt.value',
        P3DS_TRANSID: 'p3ds-1',
        P3DS_PROCTRANSID: 'p3ds-proc-1',
        REQ_ID: '77',
        CUST_ID: 'cust-3ds',
        PMT_ID: 'card-3ds',
        TRANS_ID: [],
      };
    const id = String(++this.serial);
    const order: StubOrder = {
      reference: body.XTL_ORDER_ID ?? '',
      transId: id,
      amount: body.LI_VALUE_1 ?? '',
      currency: body.REQUEST_CURRENCY ?? '',
      customerId: body.CUST_ID ?? 'cust-' + id,
      cardId: body.PMT_ID ?? 'card-' + id,
      status:
        this.mode === 'decline' || this.mode === 'soft'
          ? 'DECLINED'
          : 'APPROVED',
    };
    this.orders.push(order);
    return this.mode === 'lost' ? null : this.describe(order);
  }

  private describe(order: StubOrder) {
    return {
      TRANS_STATUS_NAME: order.status === 'DECLINED' ? 'DECLINED' : 'APPROVED',
      TRANS_ID: Number(order.transId),
      CUST_ID: order.customerId,
      PMT_ID: order.cardId,
      CARD_BRAND_NAME: 'Visa',
      PMT_L4: '1111',
      ...(order.status === 'DECLINED' && {
        SERVICE_ADVICE: 'Declined',
        PROCESSOR_RESPONSE: this.mode === 'soft' ? '51' : '05',
      }),
    };
  }

  /** A signed call as Inovio sends it, optionally with changed fields. */
  postback(
    order: StubOrder,
    type: string,
    change: Record<string, unknown> = {},
    secret = this.postbackSecret
  ) {
    const body = JSON.stringify({
      EVENT: {
        TYPE: type,
        TRANSACTION: { TRANS_ID: Number(order.transId) },
        PURCHASE_ORDER: {
          PO_ID_XTL: order.reference,
          PO_VALUE: order.amount,
          CURR_CODE_ALPHA: order.currency,
        },
        CUST_ID: order.customerId,
        PMT_ID: order.cardId,
        ...change,
      },
    });
    return new Request('http://localhost:3030/api/webhooks/inovio', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-signature': createHmac('sha256', secret).update(body).digest('hex'),
      },
      body,
    });
  }
}
