import type { Transport } from '../transport.js';
import { HeartbeatClient } from './heartbeat/client.js';
import { PostMessageChannel } from './postMessageChannel.js';

const NON_CLICK_ESTABLISHMENT_LINK =
  'https://github.com/slide-computer/signer-js/blob/main/packages/signer-web/README.md#channels-must-be-established-in-a-click-handler';

/** Error thrown by {@link PostMessageTransport} for transport-level failures. */
export class PostMessageTransportError extends Error {}

/** Options for creating a {@link PostMessageTransport}. */
export interface PostMessageTransportOptions {
  /**
   * The signer's RPC URL. Must be a secure context (HTTPS, localhost, or 127.0.0.1).
   *
   * A promise lets a relying party finish building the URL (e.g. a query
   * parameter it reads from its own origin) without delaying the click that
   * opens the signer window. When the promise has resolved by the time
   * {@link PostMessageTransport.establishChannel} is called, the window opens at
   * the URL directly. Otherwise it opens at `about:blank` within the click and
   * navigates to the URL once the promise resolves.
   */
  url: string | Promise<string>;
  /**
   * Window features string passed to `window.open()`.
   * @example "toolbar=0,location=0,menubar=0,width=500,height=500,left=100,top=100"
   */
  windowOpenerFeatures?: string;
  /**
   * The relying party window, used to listen for incoming `postMessage` events.
   * @default globalThis.window
   */
  window?: Window;
  /**
   * Time in milliseconds to wait for an open signer window to complete the ICRC-29 handshake.
   * A closed signer window fails establishment at the next status poll.
   * @default 120000
   */
  establishTimeout?: number;
  /**
   * Time in milliseconds the channel can remain in "pending" status
   * before the connection is considered failed.
   * @default 300000
   */
  pendingTimeout?: number;
  /**
   * Time in milliseconds without a heartbeat response from a signer window
   * that is still open after which the channel is considered disconnected.
   * A closed signer window disconnects at the next status poll.
   * @default 10000
   */
  disconnectTimeout?: number;
  /**
   * Interval in milliseconds between ICRC-29 heartbeat status polls.
   * @default 300
   */
  statusPollingRate?: number;
  /**
   * Source of random UUIDs for heartbeat request IDs.
   * @default globalThis.crypto
   */
  crypto?: Pick<Crypto, 'randomUUID'>;
  /**
   * Manage focus between the relying party and signer windows.
   * When true, the signer window is focused on send and the relying
   * party window is focused on close.
   * @default true
   */
  manageFocus?: boolean;
  /**
   * Close the signer window if the heartbeat handshake times out.
   * @default true
   */
  closeOnEstablishTimeout?: boolean;
  /**
   * Close the signer window if it stays in "pending" status too long.
   * @default true
   */
  closeOnPendingTimeout?: boolean;
  /**
   * Detect and reject attempts to open the signer window outside a
   * click handler. Browsers like Safari block popups opened without
   * user interaction.
   * @default true
   */
  detectNonClickEstablishment?: boolean;
}

// Whether `value` is a URL a signer window may be opened at: HTTPS, or a
// localhost or 127.0.0.1 host.
const isSecureSignerUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' ||
      url.hostname === '127.0.0.1' ||
      url.hostname.split('.').slice(-1)[0] === 'localhost'
    );
  } catch {
    return false;
  }
};

// The name of the signer window for `url`, so a later sign-in reuses a signer
// window of the same origin that is still open instead of opening another.
const signerWindowName = (url: string): string => `${new URL(url).origin}-signer-window`;

// Tracks whether we're inside a click event handler.
// Capture phase sets true, bubble phase resets to false.
let withinClick = false;
if (globalThis.window) {
  globalThis.window.addEventListener('click', () => (withinClick = true), true);
  globalThis.window.addEventListener('click', () => (withinClick = false));
}

/**
 * ICRC-29 post message transport for communicating with web-based signers.
 *
 * Opens a window to the signer's URL and establishes a communication channel
 * using the ICRC-29 heartbeat protocol (`icrc29_status` polling). Messages
 * are exchanged via `window.postMessage`.
 * @see https://github.com/dfinity/wg-identity-authentication/blob/main/topics/icrc_29_window_post_message_transport.md
 * @example
 * ```ts
 * const transport = new PostMessageTransport({ url: "https://oisy.com/sign" });
 * const signer = new Signer({ transport });
 * ```
 */
export class PostMessageTransport implements Transport {
  readonly #options: Required<PostMessageTransportOptions>;
  // The signer URL once known: the `url` option itself when it is a string,
  // or the value its promise resolved to. A promise can't be inspected
  // synchronously, and the window has to open synchronously within the click.
  #resolvedUrl?: string;

  constructor(options: PostMessageTransportOptions) {
    if (typeof options.url === 'string') {
      if (!isSecureSignerUrl(options.url)) {
        throw new PostMessageTransportError('Invalid signer RPC url');
      }
      this.#resolvedUrl = options.url;
    } else {
      options.url.then(
        url => {
          this.#resolvedUrl = url;
        },
        // `establishChannel` reports a rejected URL when it awaits it; ignored
        // here so a rejection before then is not unhandled.
        () => undefined,
      );
    }

    this.#options = {
      windowOpenerFeatures: '',
      window: globalThis.window,
      establishTimeout: 120000,
      pendingTimeout: 300000,
      disconnectTimeout: 10000,
      statusPollingRate: 300,
      crypto: globalThis.crypto,
      manageFocus: true,
      closeOnEstablishTimeout: true,
      closeOnPendingTimeout: true,
      detectNonClickEstablishment: true,
      ...options,
    };
  }

  /**
   * Opens the signer window and establishes a communication channel
   * via the ICRC-29 heartbeat handshake. When the `url` option is a promise
   * that has not resolved yet, the window opens at `about:blank` and navigates
   * to the URL once it resolves.
   * @throws {PostMessageTransportError} If called outside a click handler
   *   (when `detectNonClickEstablishment` is enabled), if the window
   *   cannot be opened, if the `url` promise rejects or resolves to a URL that
   *   is not a secure context, if the window is closed before it navigates
   *   there, or if the handshake times out.
   */
  establishChannel(): Promise<PostMessageChannel> {
    if (this.#options.detectNonClickEstablishment && !withinClick) {
      return Promise.reject(
        new PostMessageTransportError(
          `Signer window should not be opened outside of click handler, see: ${NON_CLICK_ESTABLISHMENT_LINK}`,
        ),
      );
    }
    const url = this.#resolvedUrl;
    if (url !== undefined && !isSecureSignerUrl(url)) {
      return Promise.reject(new PostMessageTransportError('Invalid signer RPC url'));
    }
    let signerWindow: Window;
    try {
      const result =
        url === undefined
          ? this.#options.window.open('about:blank', '_blank', this.#options.windowOpenerFeatures)
          : this.#options.window.open(
              url,
              signerWindowName(url),
              this.#options.windowOpenerFeatures,
            );
      if (!result) {
        return Promise.reject(new PostMessageTransportError('Signer window could not be opened'));
      }
      signerWindow = result;
    } catch (error) {
      return Promise.reject(
        new PostMessageTransportError(
          error instanceof Error ? error.message : 'Signer window could not be opened',
        ),
      );
    }

    if (url !== undefined) {
      return this.#establish(signerWindow);
    }
    return this.#navigate(signerWindow).then(() => this.#establish(signerWindow));
  }

  // Navigates a window opened at `about:blank` to the signer URL once the `url`
  // promise resolves, closing it when there is no URL to navigate to.
  async #navigate(signerWindow: Window): Promise<void> {
    // Polls the window while the url is pending, so a window the user closes
    // fails establishment then rather than whenever the url settles.
    let closedPoll: ReturnType<typeof setInterval> | undefined;
    const closed = new Promise<undefined>(resolve => {
      closedPoll = setInterval(() => {
        if (signerWindow.closed) {
          resolve(undefined);
        }
      }, this.#options.statusPollingRate);
    });
    let url: string | undefined;
    try {
      url = await Promise.race([this.#options.url, closed]);
    } catch {
      signerWindow.close();
      throw new PostMessageTransportError('Signer RPC url could not be resolved');
    } finally {
      clearInterval(closedPoll);
    }
    if (url === undefined || signerWindow.closed) {
      throw new PostMessageTransportError('Signer window was closed');
    }
    if (!isSecureSignerUrl(url)) {
      signerWindow.close();
      throw new PostMessageTransportError('Invalid signer RPC url');
    }
    // Still at about:blank, so same-origin: it takes the name it would have
    // been opened with had the URL been known.
    signerWindow.name = signerWindowName(url);
    signerWindow.location.replace(url);
  }

  // Runs the ICRC-29 heartbeat handshake with a window open at the signer URL.
  #establish(signerWindow: Window): Promise<PostMessageChannel> {
    return new Promise<PostMessageChannel>((resolve, reject) => {
      let channel: PostMessageChannel;
      new HeartbeatClient({
        ...this.#options,
        signerWindow,
        onEstablish: (origin, status) => {
          channel = new PostMessageChannel({
            ...this.#options,
            signerOrigin: origin,
            signerWindow,
            signerStatus: status,
          });
          resolve(channel);
        },
        onEstablishTimeout: () => {
          if (this.#options.closeOnEstablishTimeout) {
            signerWindow.close();
          }
          reject(
            new PostMessageTransportError(
              'Communication channel could not be established within a reasonable time',
            ),
          );
        },
        onPendingTimeout: () => {
          if (this.#options.closeOnPendingTimeout) {
            signerWindow.close();
          }
          reject(new PostMessageTransportError('Communication channel was pending for too long'));
        },
        onDisconnect: () => channel.close(),
        onStatusChange: status => channel.changeStatus(status),
      });
    });
  }
}
