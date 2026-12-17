import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PostMessageTransport, PostMessageTransportError } from './postMessageTransport.js';

// Creates a mock Window that simulates the relying party window.
// It supports addEventListener/removeEventListener for "message" events,
// open() to create a mock signer window, and focus().
const createMockWindow = () => {
  const listeners = new Map<string, Set<(event: any) => void>>();

  const addEventListener = (event: string, listener: (event: any) => void) => {
    const set = listeners.get(event) ?? new Set();
    listeners.set(event, set);
    set.add(listener);
  };

  const removeEventListener = (event: string, listener: (event: any) => void) => {
    listeners.get(event)?.delete(listener);
  };

  const dispatchEvent = (event: { type: string; [key: string]: any }) => {
    listeners.get(event.type)?.forEach(l => l(event));
  };

  return {
    addEventListener,
    removeEventListener,
    dispatchEvent,
    focus: vi.fn(),
    open: vi.fn(),
    opener: null,
  } as unknown as Window & { dispatchEvent: (event: any) => void };
};

// Creates a mock signer window that auto-responds to icrc29_status heartbeat
// requests by dispatching a response on the relying party window.
const createMockSignerWindow = (
  relyingPartyWindow: Window & { dispatchEvent: (event: any) => void },
  origin: string,
  status: 'pending' | 'ready' = 'ready',
) => {
  const signerWindow = {
    postMessage: vi.fn((data: any, _targetOrigin: string) => {
      // Auto-respond to heartbeat status requests
      if (data?.method === 'icrc29_status' && data?.id) {
        queueMicrotask(() => {
          relyingPartyWindow.dispatchEvent({
            type: 'message',
            data: { jsonrpc: '2.0', id: data.id, result: status },
            origin,
            source: signerWindow,
          });
        });
      }
    }),
    close: vi.fn(),
    focus: vi.fn(),
    closed: false,
  };
  return signerWindow;
};

let idCounter = 0;
const mockCrypto = { randomUUID: () => `heartbeat-${++idCounter}` } as Pick<Crypto, 'randomUUID'>;

beforeEach(() => {
  idCounter = 0;
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('PostMessageTransport', () => {
  describe('constructor', () => {
    it('rejects non-secure URLs', () => {
      expect(() => new PostMessageTransport({ url: 'http://example.com' })).toThrow(
        PostMessageTransportError,
      );
    });

    it('accepts https URLs', () => {
      expect(
        () =>
          new PostMessageTransport({
            url: 'https://signer.example.com',
            detectNonClickEstablishment: false,
          }),
      ).not.toThrow();
    });

    it('accepts localhost URLs', () => {
      expect(
        () =>
          new PostMessageTransport({
            url: 'http://localhost:3000',
            detectNonClickEstablishment: false,
          }),
      ).not.toThrow();
    });

    it('accepts other loopback URLs', () => {
      for (const url of ['http://127.0.0.2:8080', 'http://[::1]:8080']) {
        expect(
          () => new PostMessageTransport({ url, detectNonClickEstablishment: false }),
        ).not.toThrow();
      }
    });

    it('rejects a non-http scheme on a loopback host', () => {
      expect(
        () =>
          new PostMessageTransport({
            url: 'ftp://localhost/sign',
            detectNonClickEstablishment: false,
          }),
      ).toThrow(PostMessageTransportError);
    });

    it('accepts 127.0.0.1 URLs', () => {
      expect(
        () =>
          new PostMessageTransport({
            url: 'http://127.0.0.1:8080',
            detectNonClickEstablishment: false,
          }),
      ).not.toThrow();
    });
  });

  describe('establishChannel', () => {
    it('throws when opened outside click handler with detection enabled', async () => {
      const mockWindow = createMockWindow();
      const transport = new PostMessageTransport({
        url: 'https://signer.example.com',
        window: mockWindow,
        detectNonClickEstablishment: true,
      });

      await expect(transport.establishChannel()).rejects.toThrow(
        'Signer window should not be opened outside of click handler',
      );
    });

    it('opens a signer window and establishes a channel', async () => {
      const mockWindow = createMockWindow();
      const signerOrigin = 'https://signer.example.com';
      const signerWindow = createMockSignerWindow(mockWindow, signerOrigin);
      mockWindow.open = vi.fn(() => signerWindow) as any;

      const transport = new PostMessageTransport({
        url: `${signerOrigin}/sign`,
        window: mockWindow,
        crypto: mockCrypto,
        detectNonClickEstablishment: false,
        statusPollingRate: 10,
        establishTimeout: 1000,
      });

      const channel = await transport.establishChannel();

      expect(mockWindow.open).toHaveBeenCalled();
      expect(channel).toBeDefined();
      expect(channel.closed).toBe(false);
    });

    it('opens the window at a promised url directly once it has resolved', async () => {
      const mockWindow = createMockWindow();
      const signerOrigin = 'https://signer.example.com';
      const signerWindow = createMockSignerWindow(mockWindow, signerOrigin);
      mockWindow.open = vi.fn(() => signerWindow) as any;

      const transport = new PostMessageTransport({
        url: Promise.resolve(`${signerOrigin}/sign`),
        window: mockWindow,
        crypto: mockCrypto,
        detectNonClickEstablishment: false,
        statusPollingRate: 10,
        establishTimeout: 1000,
      });
      await Promise.resolve();

      const channel = await transport.establishChannel();

      expect(mockWindow.open).toHaveBeenCalledWith(
        `${signerOrigin}/sign`,
        'signer-window-heartbeat-1',
        '',
      );
      expect(channel.closed).toBe(false);
    });

    it('reuses the window name of the transport each time it opens', async () => {
      const mockWindow = createMockWindow();
      const signerOrigin = 'https://signer.example.com';
      mockWindow.open = vi.fn(() => createMockSignerWindow(mockWindow, signerOrigin)) as any;
      const options = {
        url: `${signerOrigin}/sign`,
        window: mockWindow,
        crypto: mockCrypto,
        detectNonClickEstablishment: false,
        statusPollingRate: 10,
        establishTimeout: 1000,
      };
      const transport = new PostMessageTransport(options);
      const otherTransport = new PostMessageTransport(options);

      await transport.establishChannel();
      await transport.establishChannel();
      await otherTransport.establishChannel();

      const names = vi.mocked(mockWindow.open).mock.calls.map(call => call[1]);
      expect(names[0]).toBe(names[1]);
      expect(names[2]).not.toBe(names[0]);
    });

    it('opens about:blank within the call and navigates once a pending url resolves', async () => {
      const mockWindow = createMockWindow();
      const signerOrigin = 'https://signer.example.com';
      const signerWindow = Object.assign(createMockSignerWindow(mockWindow, signerOrigin), {
        location: { replace: vi.fn() },
      });
      mockWindow.open = vi.fn(() => signerWindow) as any;
      let resolveUrl!: (url: string) => void;

      const transport = new PostMessageTransport({
        url: new Promise<string>(resolve => (resolveUrl = resolve)),
        window: mockWindow,
        crypto: mockCrypto,
        detectNonClickEstablishment: false,
        statusPollingRate: 10,
        establishTimeout: 1000,
      });

      const channelPromise = transport.establishChannel();
      expect(mockWindow.open).toHaveBeenCalledWith('about:blank', 'signer-window-heartbeat-1', '');
      expect(signerWindow.location.replace).not.toHaveBeenCalled();

      resolveUrl(`${signerOrigin}/sign`);
      const channel = await channelPromise;

      expect(signerWindow.location.replace).toHaveBeenCalledWith(`${signerOrigin}/sign`);
      expect(channel.closed).toBe(false);
    });

    it('closes the window instead of navigating when a pending url rejects', async () => {
      const mockWindow = createMockWindow();
      const signerWindow = Object.assign(
        createMockSignerWindow(mockWindow, 'https://signer.example.com'),
        { location: { replace: vi.fn() } },
      );
      signerWindow.close = vi.fn(() => (signerWindow.closed = true)) as any;
      mockWindow.open = vi.fn(() => signerWindow) as any;
      let rejectUrl!: (error: Error) => void;

      const transport = new PostMessageTransport({
        url: new Promise<string>((_resolve, reject) => (rejectUrl = reject)),
        window: mockWindow,
        crypto: mockCrypto,
        detectNonClickEstablishment: false,
        statusPollingRate: 10,
      });

      const channelPromise = transport.establishChannel();
      rejectUrl(new Error('lookup failed'));

      await expect(channelPromise).rejects.toThrow(PostMessageTransportError);
      expect(signerWindow.close).toHaveBeenCalled();
      expect(signerWindow.location.replace).not.toHaveBeenCalled();
    });

    it('closes the window instead of navigating when a pending url is not a secure context', async () => {
      const mockWindow = createMockWindow();
      const signerWindow = Object.assign(
        createMockSignerWindow(mockWindow, 'http://signer.example.com'),
        { location: { replace: vi.fn() } },
      );
      signerWindow.close = vi.fn(() => (signerWindow.closed = true)) as any;
      mockWindow.open = vi.fn(() => signerWindow) as any;
      let resolveUrl!: (url: string) => void;

      const transport = new PostMessageTransport({
        url: new Promise<string>(resolve => (resolveUrl = resolve)),
        window: mockWindow,
        crypto: mockCrypto,
        detectNonClickEstablishment: false,
        statusPollingRate: 10,
      });

      const channelPromise = transport.establishChannel();
      resolveUrl('http://signer.example.com/sign');

      await expect(channelPromise).rejects.toThrow(PostMessageTransportError);
      expect(signerWindow.close).toHaveBeenCalled();
      expect(signerWindow.location.replace).not.toHaveBeenCalled();
    });

    it('rejects once the window is closed while a pending url never settles', async () => {
      const mockWindow = createMockWindow();
      const signerWindow = Object.assign(
        createMockSignerWindow(mockWindow, 'https://signer.example.com'),
        { location: { replace: vi.fn() } },
      );
      mockWindow.open = vi.fn(() => signerWindow) as any;

      const transport = new PostMessageTransport({
        url: new Promise<string>(() => undefined),
        window: mockWindow,
        crypto: mockCrypto,
        detectNonClickEstablishment: false,
        statusPollingRate: 10,
      });

      const channelPromise = transport.establishChannel();
      signerWindow.closed = true;

      await expect(channelPromise).rejects.toThrow(PostMessageTransportError);
      expect(signerWindow.location.replace).not.toHaveBeenCalled();
    });

    it('throws when window.open returns null', async () => {
      const mockWindow = createMockWindow();
      mockWindow.open = vi.fn(() => null) as any;

      const transport = new PostMessageTransport({
        url: 'https://signer.example.com/sign',
        window: mockWindow,
        detectNonClickEstablishment: false,
      });

      await expect(transport.establishChannel()).rejects.toThrow(
        'Signer window could not be opened',
      );
    });

    it('times out when signer does not respond', async () => {
      const mockWindow = createMockWindow();
      const signerWindow = {
        postMessage: vi.fn(),
        close: vi.fn(),
        focus: vi.fn(),
        closed: false,
      };
      mockWindow.open = vi.fn(() => signerWindow) as any;

      const transport = new PostMessageTransport({
        url: 'https://signer.example.com/sign',
        window: mockWindow,
        crypto: mockCrypto,
        detectNonClickEstablishment: false,
        statusPollingRate: 10,
        establishTimeout: 50,
      });

      await expect(transport.establishChannel()).rejects.toThrow(
        'Communication channel could not be established within a reasonable time',
      );
    });

    it('closes signer window on establish timeout when configured', async () => {
      const mockWindow = createMockWindow();
      const signerWindow = {
        postMessage: vi.fn(),
        close: vi.fn(),
        focus: vi.fn(),
        closed: false,
      };
      mockWindow.open = vi.fn(() => signerWindow) as any;

      const transport = new PostMessageTransport({
        url: 'https://signer.example.com/sign',
        window: mockWindow,
        crypto: mockCrypto,
        detectNonClickEstablishment: false,
        statusPollingRate: 10,
        establishTimeout: 50,
        closeOnEstablishTimeout: true,
      });

      await expect(transport.establishChannel()).rejects.toThrow();
      expect(signerWindow.close).toHaveBeenCalled();
    });

    it('does not close signer window on timeout when closeOnEstablishTimeout is false', async () => {
      const mockWindow = createMockWindow();
      const signerWindow = {
        postMessage: vi.fn(),
        close: vi.fn(),
        focus: vi.fn(),
        closed: false,
      };
      mockWindow.open = vi.fn(() => signerWindow) as any;

      const transport = new PostMessageTransport({
        url: 'https://signer.example.com/sign',
        window: mockWindow,
        crypto: mockCrypto,
        detectNonClickEstablishment: false,
        statusPollingRate: 10,
        establishTimeout: 50,
        closeOnEstablishTimeout: false,
      });

      await expect(transport.establishChannel()).rejects.toThrow();
      expect(signerWindow.close).not.toHaveBeenCalled();
    });

    it('establishes with pending status', async () => {
      const mockWindow = createMockWindow();
      const signerOrigin = 'https://signer.example.com';
      const signerWindow = createMockSignerWindow(mockWindow, signerOrigin, 'pending');
      mockWindow.open = vi.fn(() => signerWindow) as any;

      const transport = new PostMessageTransport({
        url: `${signerOrigin}/sign`,
        window: mockWindow,
        crypto: mockCrypto,
        detectNonClickEstablishment: false,
        statusPollingRate: 10,
        establishTimeout: 1000,
      });

      const channel = await transport.establishChannel();

      expect(channel).toBeDefined();
    });
  });
});
