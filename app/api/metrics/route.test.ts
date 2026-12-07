import { GET } from './route';

jest.mock('next/server', () => {
  class MockNextResponse {
    status: number;
    headers: Headers;
    private bodyText: string;

    constructor(
      body?: BodyInit | null,
      init?: { status?: number; headers?: Record<string, string> }
    ) {
      this.status = init?.status ?? 200;
      this.headers = new Headers(init?.headers ?? {});
      this.bodyText = typeof body === 'string' ? body : '';
    }

    async text() {
      return this.bodyText;
    }

    async json() {
      return JSON.parse(this.bodyText);
    }

    static json(
      body: unknown,
      init?: { status?: number; headers?: Record<string, string> }
    ) {
      return new MockNextResponse(JSON.stringify(body), init);
    }
  }

  return {
    NextRequest: jest.fn(),
    NextResponse: MockNextResponse,
  };
});

jest.mock('@/lib/metrics', () => ({
  registry: {
    contentType: 'text/plain; version=0.0.4',
    metrics: jest.fn().mockResolvedValue('api_requests_total 1\n'),
  },
}));

jest.mock('@/utils/logger', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));

describe('GET /api/metrics', () => {
  const originalToken = process.env.METRICS_AUTH_TOKEN;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.METRICS_AUTH_TOKEN;
  });

  afterAll(() => {
    if (originalToken === undefined) {
      delete process.env.METRICS_AUTH_TOKEN;
    } else {
      process.env.METRICS_AUTH_TOKEN = originalToken;
    }
  });

  it('returns 404 when METRICS_AUTH_TOKEN is unset', async () => {
    const req = new Request('http://localhost:3000/api/metrics') as any;
    const res = await GET(req);
    expect(res.status).toBe(404);
  });

  it('returns 401 when bearer token is missing or wrong', async () => {
    process.env.METRICS_AUTH_TOKEN = 'secret-metrics-token';

    const missing = await GET(
      new Request('http://localhost:3000/api/metrics') as any
    );
    expect(missing.status).toBe(401);

    const wrong = await GET(
      new Request('http://localhost:3000/api/metrics', {
        headers: { authorization: 'Bearer wrong-token' },
      }) as any
    );
    expect(wrong.status).toBe(401);
  });

  it('returns 200 with metrics when bearer token matches', async () => {
    process.env.METRICS_AUTH_TOKEN = 'secret-metrics-token';

    const res = await GET(
      new Request('http://localhost:3000/api/metrics', {
        headers: { authorization: 'Bearer secret-metrics-token' },
      }) as any
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('api_requests_total');
  });
});
