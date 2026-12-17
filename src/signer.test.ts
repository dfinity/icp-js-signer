import { Ed25519KeyIdentity } from '@icp-sdk/core/identity';
import { Principal } from '@icp-sdk/core/principal';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Signer, SignerError, type SignerRequestTransformFn } from './signer.js';
import type { Channel, JsonRpcRequest, JsonRpcResponse, Transport } from './transport.js';

const NETWORK_ERROR = 4000;

const createMockChannel = (respondWith: (request: JsonRpcRequest) => JsonRpcResponse): Channel => {
  const closeListeners = new Set<() => void>();
  let responseListener: ((response: JsonRpcResponse) => void) | undefined;

  return {
    closed: false,
    addEventListener(...args: [string, (...args: any[]) => void]) {
      const [event, listener] = args;
      if (event === 'response') {
        responseListener = listener;
        return () => {
          responseListener = undefined;
        };
      }
      if (event === 'close') {
        closeListeners.add(listener);
        return () => {
          closeListeners.delete(listener);
        };
      }
      return () => {};
    },
    async send(request: JsonRpcRequest | Promise<JsonRpcRequest>): Promise<void> {
      const resolved = await request;
      // Simulate async signer response
      queueMicrotask(() => {
        responseListener?.(respondWith(resolved));
      });
    },
    close(): Promise<void> {
      this.closed = true;
      closeListeners.forEach(l => l());
      return Promise.resolve();
    },
  };
};

const createMockTransport = (
  respondWith: (request: JsonRpcRequest) => JsonRpcResponse,
): Transport => ({
  establishChannel: () => Promise.resolve(createMockChannel(respondWith)),
});

let idCounter = 0;
const mockCrypto = { randomUUID: () => `test-id-${++idCounter}` } as Pick<Crypto, 'randomUUID'>;

const createSigner = (respondWith: (request: JsonRpcRequest) => JsonRpcResponse) => {
  const transport = createMockTransport(respondWith);
  return new Signer({ transport, crypto: mockCrypto });
};

beforeEach(() => {
  idCounter = 0;
});

describe('Signer', () => {
  describe('transport', () => {
    it('returns the transport', () => {
      const transport = createMockTransport(() => ({
        jsonrpc: '2.0',
        id: 1,
        result: '',
      }));
      const signer = new Signer({ transport, crypto: mockCrypto });
      expect(signer.transport).toBe(transport);
    });
  });

  describe('openChannel', () => {
    it('establishes a channel', async () => {
      const transport = createMockTransport(() => ({
        jsonrpc: '2.0',
        id: 1,
        result: '',
      }));
      const channel = await new Signer({
        transport,
        crypto: mockCrypto,
      }).openChannel();
      expect(channel.closed).toBe(false);
    });

    it('reuses an existing open channel', async () => {
      const transport = createMockTransport(() => ({
        jsonrpc: '2.0',
        id: 1,
        result: '',
      }));
      const spy = vi.spyOn(transport, 'establishChannel');
      const signer = new Signer({ transport, crypto: mockCrypto });

      const channel1 = await signer.openChannel();
      const channel2 = await signer.openChannel();

      expect(channel1).toBe(channel2);
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('establishes a new channel after closing', async () => {
      const transport = createMockTransport(() => ({
        jsonrpc: '2.0',
        id: 1,
        result: '',
      }));
      const spy = vi.spyOn(transport, 'establishChannel');
      const signer = new Signer({ transport, crypto: mockCrypto });

      await signer.openChannel();
      await signer.closeChannel();
      await signer.openChannel();

      expect(spy).toHaveBeenCalledTimes(2);
    });

    it('wraps transport errors as SignerError with cause', async () => {
      const transportError = new Error('connection failed');
      const transport: Transport = {
        establishChannel: () => Promise.reject(transportError),
      };
      const signer = new Signer({ transport, crypto: mockCrypto });

      await expect(signer.openChannel()).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(SignerError);
        expect((error as SignerError).code).toBe(NETWORK_ERROR);
        expect((error as SignerError).cause).toBe(transportError);
        return true;
      });
    });
  });

  describe('supportedStandards', () => {
    it('returns supported standards', async () => {
      const signer = createSigner(request => ({
        jsonrpc: '2.0',
        id: request.id as string,
        result: {
          supportedStandards: [
            { name: 'ICRC-25', url: 'https://example.com' },
            { name: 'ICRC-27', url: 'https://example.com' },
          ],
        },
      }));

      const standards = await signer.getSupportedStandards();

      expect(standards).toEqual([
        { name: 'ICRC-25', url: 'https://example.com' },
        { name: 'ICRC-27', url: 'https://example.com' },
      ]);
    });
  });

  describe('requestPermissions', () => {
    it('sends scopes and returns permission states', async () => {
      const signer = createSigner(request => ({
        jsonrpc: '2.0',
        id: request.id as string,
        result: {
          scopes: [{ scope: { method: 'icrc27_accounts' }, state: 'granted' }],
        },
      }));

      const result = await signer.requestPermissions([{ method: 'icrc27_accounts' }]);

      expect(result).toEqual([{ scope: { method: 'icrc27_accounts' }, state: 'granted' }]);
    });
  });

  describe('requestDelegation', () => {
    const b64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
    const der = (identity: Ed25519KeyIdentity): Uint8Array =>
      new Uint8Array(identity.getPublicKey().toDer());
    const futureNs = (msFromNow: number): string => String((Date.now() + msFromNow) * 1_000_000);
    const response = (opts: {
      root: Ed25519KeyIdentity;
      leafDer: Uint8Array;
      expiration?: string;
      targets?: string[];
      permissions?: string;
    }) => ({
      publicKey: b64(der(opts.root)),
      signerDelegation: [
        {
          delegation: {
            pubkey: b64(opts.leafDer),
            expiration: opts.expiration ?? futureNs(60_000),
            ...(opts.targets !== undefined ? { targets: opts.targets } : {}),
            ...(opts.permissions !== undefined ? { permissions: opts.permissions } : {}),
          },
          signature: b64(new Uint8Array([1, 2, 3])),
        },
      ],
    });
    const signerFor = (opts: Parameters<typeof response>[0]): ReturnType<typeof createSigner> =>
      createSigner(request => ({
        jsonrpc: '2.0',
        id: request.id as string,
        result: response(opts),
      }));
    // Multi-hop chain, as produced by a signer that inserts an intermediate key:
    // the last hop carries the requested session key.
    const signerForChain = (opts: {
      root: Ed25519KeyIdentity;
      hops: { pubkeyDer: Uint8Array; expiration: string }[];
    }): ReturnType<typeof createSigner> =>
      createSigner(request => ({
        jsonrpc: '2.0',
        id: request.id as string,
        result: {
          publicKey: b64(der(opts.root)),
          signerDelegation: opts.hops.map(hop => ({
            delegation: { pubkey: b64(hop.pubkeyDer), expiration: hop.expiration },
            signature: b64(new Uint8Array([1, 2, 3])),
          })),
        },
      }));

    it('returns a chain that terminates at the requested key', async () => {
      const session = Ed25519KeyIdentity.generate();
      const root = Ed25519KeyIdentity.generate();
      const chain = await signerFor({
        root,
        leafDer: der(session),
      }).requestDelegation({ publicKey: session.getPublicKey() });
      const leaf = chain.delegations[chain.delegations.length - 1].delegation.pubkey;
      expect(new Uint8Array(leaf)).toEqual(der(session));
    });

    it('rejects a chain that does not terminate at the requested key', async () => {
      const session = Ed25519KeyIdentity.generate();
      await expect(
        signerFor({
          root: Ed25519KeyIdentity.generate(),
          leafDer: der(Ed25519KeyIdentity.generate()),
        }).requestDelegation({ publicKey: session.getPublicKey() }),
      ).rejects.toThrow(/requested public key/);
    });

    it('rejects an unscoped delegation when scoped targets were requested', async () => {
      const session = Ed25519KeyIdentity.generate();
      await expect(
        signerFor({
          root: Ed25519KeyIdentity.generate(),
          leafDer: der(session),
        }).requestDelegation({
          publicKey: session.getPublicKey(),
          targets: [Principal.fromText('sgymv-uiaaa-aaaaa-aaaia-cai')],
        }),
      ).rejects.toThrow(/unscoped|broader/);
    });

    it('rejects targets broader than requested', async () => {
      const session = Ed25519KeyIdentity.generate();
      await expect(
        signerFor({
          root: Ed25519KeyIdentity.generate(),
          leafDer: der(session),
          targets: ['renrk-eyaaa-aaaaa-aaada-cai'],
        }).requestDelegation({
          publicKey: session.getPublicKey(),
          targets: [Principal.fromText('sgymv-uiaaa-aaaaa-aaaia-cai')],
        }),
      ).rejects.toThrow(/broader/);
    });

    it('rejects a delegation that outlives the requested maxTimeToLive', async () => {
      const session = Ed25519KeyIdentity.generate();
      await expect(
        signerFor({
          root: Ed25519KeyIdentity.generate(),
          leafDer: der(session),
          expiration: futureNs(3_600_000),
        }).requestDelegation({
          publicKey: session.getPublicKey(),
          maxTimeToLive: 60_000n * 1_000_000n,
        }),
      ).rejects.toThrow(/maxTimeToLive/);
    });

    it('accepts a chain whose later hop outlives maxTimeToLive when an earlier hop bounds it', async () => {
      const session = Ed25519KeyIdentity.generate();
      const intermediate = Ed25519KeyIdentity.generate();
      const chain = await signerForChain({
        root: Ed25519KeyIdentity.generate(),
        hops: [
          { pubkeyDer: der(intermediate), expiration: futureNs(60_000) },
          { pubkeyDer: der(session), expiration: futureNs(30 * 24 * 3_600_000) },
        ],
      }).requestDelegation({
        publicKey: session.getPublicKey(),
        maxTimeToLive: 3_600_000n * 1_000_000n,
      });
      expect(chain.delegations).toHaveLength(2);
    });

    it('rejects a chain when every hop outlives the requested maxTimeToLive', async () => {
      const session = Ed25519KeyIdentity.generate();
      const intermediate = Ed25519KeyIdentity.generate();
      await expect(
        signerForChain({
          root: Ed25519KeyIdentity.generate(),
          hops: [
            { pubkeyDer: der(intermediate), expiration: futureNs(2 * 3_600_000) },
            { pubkeyDer: der(session), expiration: futureNs(30 * 24 * 3_600_000) },
          ],
        }).requestDelegation({
          publicKey: session.getPublicKey(),
          maxTimeToLive: 60_000n * 1_000_000n,
        }),
      ).rejects.toThrow(/maxTimeToLive/);
    });

    it('rejects an out-of-bounds expiration string without parsing it', async () => {
      const session = Ed25519KeyIdentity.generate();
      await expect(
        signerFor({
          root: Ed25519KeyIdentity.generate(),
          leafDer: der(session),
          expiration: '1'.repeat(40),
        }).requestDelegation({ publicKey: session.getPublicKey() }),
      ).rejects.toThrow(/expiration/);
    });

    it('rejects a numeric expiration (only the lossless string form is accepted)', async () => {
      const session = Ed25519KeyIdentity.generate();
      await expect(
        signerFor({
          root: Ed25519KeyIdentity.generate(),
          leafDer: der(session),
          expiration: ((Date.now() + 60_000) * 1_000_000) as unknown as string,
        }).requestDelegation({ publicKey: session.getPublicKey() }),
      ).rejects.toThrow(/expiration/);
    });

    it('rejects an expiration above the u64 range', async () => {
      const session = Ed25519KeyIdentity.generate();
      await expect(
        signerFor({
          root: Ed25519KeyIdentity.generate(),
          leafDer: der(session),
          expiration: (2n ** 64n).toString(), // 20 digits, passes the length bound
        }).requestDelegation({ publicKey: session.getPublicKey() }),
      ).rejects.toThrow(/expiration/);
    });

    it('round-trips the delegation permissions scope', async () => {
      const session = Ed25519KeyIdentity.generate();
      const chain = await signerFor({
        root: Ed25519KeyIdentity.generate(),
        leafDer: der(session),
        permissions: 'queries',
      }).requestDelegation({ publicKey: session.getPublicKey() });

      expect(chain.delegations[0].delegation.permissions).toBe('queries');
    });

    it('leaves permissions undefined when the signer omits them', async () => {
      const session = Ed25519KeyIdentity.generate();
      const chain = await signerFor({
        root: Ed25519KeyIdentity.generate(),
        leafDer: der(session),
      }).requestDelegation({ publicKey: session.getPublicKey() });

      expect(chain.delegations[0].delegation.permissions).toBeUndefined();
    });
  });

  describe('permissions', () => {
    it('returns current permissions', async () => {
      const signer = createSigner(request => ({
        jsonrpc: '2.0',
        id: request.id as string,
        result: {
          scopes: [{ scope: { method: 'icrc27_accounts' }, state: 'denied' }],
        },
      }));

      const result = await signer.getPermissions();

      expect(result).toEqual([{ scope: { method: 'icrc27_accounts' }, state: 'denied' }]);
    });
  });

  describe('accounts', () => {
    it('returns parsed accounts with Principal owners', async () => {
      const principal = Principal.fromText('sgymv-uiaaa-aaaaa-aaaia-cai');
      const signer = createSigner(request => ({
        jsonrpc: '2.0',
        id: request.id as string,
        result: {
          accounts: [{ owner: principal.toText() }],
        },
      }));

      const accounts = await signer.getAccounts();

      expect(accounts).toHaveLength(1);
      expect(accounts[0].owner.toText()).toBe(principal.toText());
      expect(accounts[0].subaccount).toBeUndefined();
    });

    it('decodes base64 subaccounts', async () => {
      const signer = createSigner(request => ({
        jsonrpc: '2.0',
        id: request.id as string,
        result: {
          accounts: [
            {
              owner: 'sgymv-uiaaa-aaaaa-aaaia-cai',
              subaccount: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAE=',
            },
          ],
        },
      }));

      const accounts = await signer.getAccounts();

      expect(accounts[0].subaccount).toBeInstanceOf(Uint8Array);
      expect((accounts[0].subaccount as Uint8Array)[31]).toBe(1);
    });
  });

  describe('callCanister', () => {
    it('sends call and returns decoded contentMap and certificate', async () => {
      const contentMap = btoa('contentMap');
      const certificate = btoa('certificate');

      const signer = createSigner(request => ({
        jsonrpc: '2.0',
        id: request.id as string,
        result: { contentMap, certificate },
      }));

      const result = await signer.callCanister({
        canisterId: Principal.fromText('sgymv-uiaaa-aaaaa-aaaia-cai'),
        sender: Principal.fromText('sgymv-uiaaa-aaaaa-aaaia-cai'),
        method: 'transfer',
        arg: new Uint8Array([1, 2, 3]),
      });

      expect(result.contentMap).toBeInstanceOf(Uint8Array);
      expect(result.certificate).toBeInstanceOf(Uint8Array);
    });
  });

  describe('error handling', () => {
    it('throws SignerError on JSON-RPC error response', async () => {
      const signer = createSigner(request => ({
        jsonrpc: '2.0',
        id: request.id as string,
        error: { code: 3000, message: 'Permission not granted' },
      }));

      await expect(signer.getSupportedStandards()).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(SignerError);
        expect((error as SignerError).code).toBe(3000);
        expect((error as SignerError).message).toBe('Permission not granted');
        return true;
      });
    });

    it('throws SignerError when channel closes before response', async () => {
      const closeListeners = new Set<() => void>();
      const transport: Transport = {
        establishChannel: () =>
          Promise.resolve({
            closed: false,
            addEventListener(...args: [string, (...args: any[]) => void]) {
              const [event, listener] = args;
              if (event === 'close') {
                closeListeners.add(listener);
                return () => {
                  closeListeners.delete(listener);
                };
              }
              return () => {};
            },
            send() {
              // Close the channel after send instead of responding
              queueMicrotask(() => closeListeners.forEach(l => l()));
              return Promise.resolve();
            },
            async close() {},
          }),
      };

      const signer = new Signer({ transport, crypto: mockCrypto });

      await expect(signer.getSupportedStandards()).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(SignerError);
        expect((error as SignerError).code).toBe(NETWORK_ERROR);
        return true;
      });
    });

    it('throws SignerError when channel.send fails', async () => {
      const sendError = new Error('send failed');
      const transport: Transport = {
        establishChannel: () =>
          Promise.resolve({
            closed: false,
            addEventListener: () => () => {},
            send() {
              return Promise.reject(sendError);
            },
            async close() {},
          }),
      };
      const signer = new Signer({ transport, crypto: mockCrypto });

      await expect(signer.getSupportedStandards()).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(SignerError);
        expect((error as SignerError).code).toBe(NETWORK_ERROR);
        expect((error as SignerError).cause).toBe(sendError);
        return true;
      });
    });
  });

  describe('transforms', () => {
    it('strips undefined values from requests', async () => {
      let sentRequest: JsonRpcRequest | undefined;
      const transport: Transport = {
        establishChannel: () =>
          Promise.resolve(
            createMockChannel(request => {
              sentRequest = request;
              return {
                jsonrpc: '2.0',
                id: request.id as string,
                result: { contentMap: btoa('cm'), certificate: btoa('cert') },
              };
            }),
          ),
      };

      const signer = new Signer({ transport, crypto: mockCrypto });
      await signer.callCanister({
        canisterId: Principal.fromText('sgymv-uiaaa-aaaaa-aaaia-cai'),
        sender: Principal.fromText('sgymv-uiaaa-aaaaa-aaaia-cai'),
        method: 'transfer',
        arg: new Uint8Array([1, 2, 3]),
      });

      expect(sentRequest?.params).not.toHaveProperty('nonce');
    });

    it('adds derivationOrigin to params when configured', async () => {
      let sentRequest: JsonRpcRequest | undefined;
      const transport: Transport = {
        establishChannel: () =>
          Promise.resolve(
            createMockChannel(request => {
              sentRequest = request;
              return {
                jsonrpc: '2.0',
                id: request.id as string,
                result: { supportedStandards: [] },
              };
            }),
          ),
      };

      const signer = new Signer({
        transport,
        crypto: mockCrypto,
        derivationOrigin: 'https://example.com',
      });
      await signer.getSupportedStandards();

      expect(sentRequest?.params).toHaveProperty('icrc95DerivationOrigin', 'https://example.com');
    });

    it('waits for a promised derivationOrigin and adds it to params', async () => {
      let sentRequest: JsonRpcRequest | undefined;
      const transport: Transport = {
        establishChannel: () =>
          Promise.resolve(
            createMockChannel(request => {
              sentRequest = request;
              return {
                jsonrpc: '2.0',
                id: request.id as string,
                result: { supportedStandards: [] },
              };
            }),
          ),
      };
      let resolveOrigin!: (origin: string | undefined) => void;

      const signer = new Signer({
        transport,
        crypto: mockCrypto,
        derivationOrigin: new Promise<string | undefined>(resolve => (resolveOrigin = resolve)),
      });
      const response = signer.getSupportedStandards();
      await Promise.resolve();
      expect(sentRequest).toBeUndefined();

      resolveOrigin('https://example.com');
      await response;

      expect(sentRequest?.params).toHaveProperty('icrc95DerivationOrigin', 'https://example.com');
    });

    it('sends without derivationOrigin when a promised one resolves to undefined', async () => {
      let sentRequest: JsonRpcRequest | undefined;
      const transport: Transport = {
        establishChannel: () =>
          Promise.resolve(
            createMockChannel(request => {
              sentRequest = request;
              return {
                jsonrpc: '2.0',
                id: request.id as string,
                result: { supportedStandards: [] },
              };
            }),
          ),
      };

      const signer = new Signer({
        transport,
        crypto: mockCrypto,
        derivationOrigin: Promise.resolve(undefined),
      });
      await signer.getSupportedStandards();

      expect(sentRequest?.params ?? {}).not.toHaveProperty('icrc95DerivationOrigin');
    });

    it('adds a promised derivationOrigin after custom transforms, as a string one', async () => {
      let sentRequest: JsonRpcRequest | undefined;
      const transport: Transport = {
        establishChannel: () =>
          Promise.resolve(
            createMockChannel(request => {
              sentRequest = request;
              return {
                jsonrpc: '2.0',
                id: request.id as string,
                result: { supportedStandards: [] },
              };
            }),
          ),
      };
      const replaceParams: SignerRequestTransformFn = request => ({ ...request, params: {} });

      const signer = new Signer({
        transport,
        crypto: mockCrypto,
        transforms: [replaceParams],
        derivationOrigin: Promise.resolve('https://example.com'),
      });
      await signer.getSupportedStandards();

      expect(sentRequest?.params).toHaveProperty('icrc95DerivationOrigin', 'https://example.com');
    });

    it('waits for a promised derivationOrigin made in another realm', async () => {
      let sentRequest: JsonRpcRequest | undefined;
      const transport: Transport = {
        establishChannel: () =>
          Promise.resolve(
            createMockChannel(request => {
              sentRequest = request;
              return {
                jsonrpc: '2.0',
                id: request.id as string,
                result: { supportedStandards: [] },
              };
            }),
          ),
      };
      // A thenable that is not a Promise of this realm, as one from an iframe is.
      const foreignPromise = {
        then: (resolve: (origin: string) => void) => resolve('https://example.com'),
      } as unknown as Promise<string>;

      const signer = new Signer({
        transport,
        crypto: mockCrypto,
        derivationOrigin: foreignPromise,
      });
      await signer.getSupportedStandards();

      expect(sentRequest?.params).toHaveProperty('icrc95DerivationOrigin', 'https://example.com');
    });

    it('rejects a request with the error of a derivationOrigin that rejected before it', async () => {
      const transport: Transport = {
        establishChannel: () =>
          Promise.resolve(
            createMockChannel(request => ({
              jsonrpc: '2.0',
              id: request.id as string,
              result: null,
            })),
          ),
      };
      const signer = new Signer({
        transport,
        crypto: mockCrypto,
        derivationOrigin: Promise.reject(new Error('lookup failed')),
      });
      await new Promise(resolve => setTimeout(resolve, 0));

      await expect(signer.getSupportedStandards()).rejects.toThrow('lookup failed');
    });

    it('applies custom transforms in order', async () => {
      let sentRequest: JsonRpcRequest | undefined;
      const transport: Transport = {
        establishChannel: () =>
          Promise.resolve(
            createMockChannel(request => {
              sentRequest = request;
              return {
                jsonrpc: '2.0',
                id: request.id as string,
                result: { supportedStandards: [] },
              };
            }),
          ),
      };

      const addFoo: SignerRequestTransformFn = request => ({
        ...request,
        params: { ...request.params, foo: 'bar' },
      });

      const signer = new Signer({
        transport,
        crypto: mockCrypto,
        transforms: [addFoo],
      });
      await signer.getSupportedStandards();

      expect(sentRequest?.params).toHaveProperty('foo', 'bar');
    });

    it('sends request unmodified when transforms is empty', async () => {
      let sentRequest: JsonRpcRequest | undefined;
      const transport: Transport = {
        establishChannel: () =>
          Promise.resolve(
            createMockChannel(request => {
              sentRequest = request;
              return {
                jsonrpc: '2.0',
                id: request.id as string,
                result: { supportedStandards: [] },
              };
            }),
          ),
      };

      const signer = new Signer({ transport, crypto: mockCrypto, transforms: [] });
      await signer.getSupportedStandards();

      expect(sentRequest?.method).toBe('icrc25_supported_standards');
    });
  });

  describe('autoCloseTransportChannel', () => {
    it('does not close the channel while another request is still pending', async () => {
      const closeSpy = vi.fn(() => Promise.resolve());
      const responseListeners = new Set<(response: JsonRpcResponse) => void>();

      const channel: Channel = {
        closed: false,
        addEventListener(...args: [string, (...args: any[]) => void]) {
          const [event, listener] = args;
          if (event === 'response') {
            responseListeners.add(listener);
            return () => {
              responseListeners.delete(listener);
            };
          }
          return () => {};
        },
        // No automatic response — the test triggers responses manually so
        // it can hold one request open while letting the other complete.
        send: () => Promise.resolve(),
        close() {
          this.closed = true;
          return closeSpy();
        },
      };

      const transport: Transport = { establishChannel: () => Promise.resolve(channel) };
      const signer = new Signer({
        transport,
        crypto: mockCrypto,
        closeTransportChannelAfter: 50,
      });

      const first = signer.sendRequest({ jsonrpc: '2.0', id: 'test-id-1', method: 'a' });
      const second = signer.sendRequest({ jsonrpc: '2.0', id: 'test-id-2', method: 'b' });

      // Drain enough microtasks for both sendRequest awaits (openChannel +
      // channel.send) to settle so the response listeners are registered
      // before the test fires synthetic responses.
      await new Promise(resolve => setTimeout(resolve, 0));

      // First responds, second is still pending — channel must stay open.
      responseListeners.forEach(l => l({ jsonrpc: '2.0', id: 'test-id-1', result: 'first' }));
      await first;
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(closeSpy).not.toHaveBeenCalled();

      // Second responds — now no pending requests, so the close timer fires.
      responseListeners.forEach(l => l({ jsonrpc: '2.0', id: 'test-id-2', result: 'second' }));
      await second;
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    it('closes the channel after a request without pending peers', async () => {
      const closeSpy = vi.fn(() => Promise.resolve());
      const transport: Transport = {
        establishChannel: () =>
          Promise.resolve({
            ...createMockChannel(request => ({
              jsonrpc: '2.0',
              id: request.id ?? 'unknown',
              result: 'ok',
            })),
            close: closeSpy,
          }),
      };
      const signer = new Signer({
        transport,
        crypto: mockCrypto,
        closeTransportChannelAfter: 50,
      });

      await signer.sendRequest({ jsonrpc: '2.0', id: 'test-id-1', method: 'solo' });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    it('does not close the channel when toggled off at runtime', async () => {
      const closeSpy = vi.fn(() => Promise.resolve());
      const transport: Transport = {
        establishChannel: () =>
          Promise.resolve({
            ...createMockChannel(request => ({
              jsonrpc: '2.0',
              id: request.id ?? 'unknown',
              result: 'ok',
            })),
            close: closeSpy,
          }),
      };
      const signer = new Signer({
        transport,
        crypto: mockCrypto,
        closeTransportChannelAfter: 50,
      });

      signer.autoCloseTransportChannel = false;
      await signer.sendRequest({ jsonrpc: '2.0', id: 'test-id-1', method: 'solo' });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(closeSpy).not.toHaveBeenCalled();
    });

    it('cancels an already-scheduled auto-close when toggled off', async () => {
      const closeSpy = vi.fn(() => Promise.resolve());
      const transport: Transport = {
        establishChannel: () =>
          Promise.resolve({
            ...createMockChannel(request => ({
              jsonrpc: '2.0',
              id: request.id ?? 'unknown',
              result: 'ok',
            })),
            close: closeSpy,
          }),
      };
      const signer = new Signer({
        transport,
        crypto: mockCrypto,
        closeTransportChannelAfter: 50,
      });

      await signer.sendRequest({ jsonrpc: '2.0', id: 'test-id-1', method: 'solo' });
      // Close has been scheduled but not yet fired (timer is 50ms).
      signer.autoCloseTransportChannel = false;
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(closeSpy).not.toHaveBeenCalled();
    });

    it('reflects the current toggle state via the getter', () => {
      const signer = new Signer({
        transport: createMockTransport(request => ({
          jsonrpc: '2.0',
          id: request.id ?? 'unknown',
          result: 'ok',
        })),
        crypto: mockCrypto,
      });

      expect(signer.autoCloseTransportChannel).toBe(true);
      signer.autoCloseTransportChannel = false;
      expect(signer.autoCloseTransportChannel).toBe(false);
      signer.autoCloseTransportChannel = true;
      expect(signer.autoCloseTransportChannel).toBe(true);
    });

    it('resumes auto-closing when re-enabled before a subsequent request', async () => {
      const closeSpy = vi.fn(() => Promise.resolve());
      const transport: Transport = {
        establishChannel: () =>
          Promise.resolve({
            ...createMockChannel(request => ({
              jsonrpc: '2.0',
              id: request.id ?? 'unknown',
              result: 'ok',
            })),
            close: closeSpy,
          }),
      };
      const signer = new Signer({
        transport,
        crypto: mockCrypto,
        closeTransportChannelAfter: 50,
      });

      signer.autoCloseTransportChannel = false;
      await signer.sendRequest({ jsonrpc: '2.0', id: 'test-id-1', method: 'first' });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(closeSpy).not.toHaveBeenCalled();

      signer.autoCloseTransportChannel = true;
      await signer.sendRequest({ jsonrpc: '2.0', id: 'test-id-2', method: 'second' });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('sendRequest', () => {
    it('ignores responses with non-matching ids', async () => {
      const transport: Transport = {
        establishChannel: () =>
          Promise.resolve({
            closed: false,
            addEventListener(...args: [string, (...args: any[]) => void]) {
              const [event, listener] = args;
              if (event === 'response') {
                // First send a response with wrong id, then correct one
                queueMicrotask(() => {
                  listener({
                    jsonrpc: '2.0',
                    id: 'wrong-id',
                    result: {
                      supportedStandards: [{ name: 'wrong', url: '' }],
                    },
                  });
                  listener({
                    jsonrpc: '2.0',
                    id: 'test-id-1',
                    result: {
                      supportedStandards: [{ name: 'correct', url: '' }],
                    },
                  });
                });
                return () => {};
              }
              return () => {};
            },
            async send() {},
            async close() {},
          }),
      };

      const signer = new Signer({ transport, crypto: mockCrypto });
      const standards = await signer.getSupportedStandards();

      expect(standards).toEqual([{ name: 'correct', url: '' }]);
    });

    it('opens the channel on the call while the request is still resolving', () => {
      const establishChannel = vi.fn(() => new Promise<Channel>(() => {}));
      const signer = new Signer({ transport: { establishChannel }, crypto: mockCrypto });

      void signer.sendRequest(new Promise<JsonRpcRequest>(() => {}));

      // Synchronously, so a window transport opens inside the user's click.
      expect(establishChannel).toHaveBeenCalledOnce();
    });

    it('sends a promised request once it resolves', async () => {
      const signer = createSigner(request => ({
        jsonrpc: '2.0',
        id: request.id ?? null,
        result: { method: request.method },
      }));

      const response = await signer.sendRequest(
        Promise.resolve<JsonRpcRequest>({ jsonrpc: '2.0', id: 'r', method: 'icrc_test' }),
      );

      expect(response).toEqual({ jsonrpc: '2.0', id: 'r', result: { method: 'icrc_test' } });
    });

    it("rejects with the caller's own error when the request rejects", async () => {
      const signer = createSigner(() => {
        throw new Error('no request was sent');
      });
      const cause = new Error('nonce unavailable');

      await expect(signer.sendRequest(Promise.reject(cause))).rejects.toBe(cause);
    });

    it("rejects with the caller's error when the channel fails after the request rejected", async () => {
      let failChannel!: (error: Error) => void;
      const transport: Transport = {
        establishChannel: () =>
          new Promise<Channel>((_, reject) => {
            failChannel = reject;
          }),
      };
      const signer = new Signer({ transport, crypto: mockCrypto });
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      const cause = new Error('nonce unavailable');
      let rejectRequest!: (error: Error) => void;

      const sent = signer.sendRequest(
        new Promise<JsonRpcRequest>((_, reject) => {
          rejectRequest = reject;
        }),
      );
      rejectRequest(cause);
      await new Promise(resolve => setTimeout(resolve, 0));
      failChannel(new Error('handshake timed out'));

      await expect(sent).rejects.toBe(cause);
      await new Promise(resolve => setTimeout(resolve, 0));
      process.off('unhandledRejection', unhandled);
      expect(unhandled).not.toHaveBeenCalled();
    });
  });
});
