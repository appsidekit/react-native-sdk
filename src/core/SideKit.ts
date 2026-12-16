/**
 * SideKit - Main SDK class
 *
 * Singleton class that manages version gating and analytics
 */

import { SettingsStore } from './SettingsStore';
import { Meerkat } from './Meerkat';
import { AuthAgent } from './AuthAgent';
import { GateInformation } from '../models/GateInformation';
import { Signal } from '../models/Signal';
import { subscribeToLifecycle } from '../utils/lifecycle';
import { getApnsEnvironment, getAppVersion } from '../utils/platform';
import { log, error, setVerbose } from '../utils/logger';
import type {
  ConfigOptions,
  AuthResult,
  AuthUser,
  AuthOtpResponse,
  AuthChannel,
  SignInResult,
  FeatureFlag,
} from '../types';

/** Current Unix time in seconds. */
const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/**
 * SideKit singleton class
 */
export class SideKit {
  private static instance: SideKit;

  // Configuration
  private _isConfigured = false;

  // Dependencies. Always present — constructed unconfigured (no API key) and
  // replaced by configure(), so call sites never null-check them. A call that
  // lands before configure() reaches the component, which reports "not
  // configured" itself and returns its failure value.
  private settingsStore = new SettingsStore();
  private meerkat = new Meerkat();
  private authAgent = new AuthAgent();

  // State
  public showUpdateScreen = false;
  public gateInformation: GateInformation | null = null;
  private _isAnalyticsEnabled = true;
  private _flags: FeatureFlag[] = [];

  // Auth state
  private _authUser: AuthUser | null = null;
  private _sessionToken: string | null = null;
  private _sessionExpiresAt: number | null = null;

  // Push state. In-memory only: the app calls registerForPush each launch (that's the
  // liveness signal), so there's nothing worth persisting. A call that lands before
  // configure() completes is deferred, not dropped — child effects run before the
  // provider's configure effect, so launch-time registration would otherwise always race.
  private _pushToken: string | null = null;
  private _pushEnvironment: 'production' | 'sandbox' = 'production';
  private _pushRegistrationPending = false;

  // Lifecycle
  private lifecycleUnsubscribe?: () => void;

  // Listeners for state changes
  private listeners = new Set<() => void>();

  /**
   * Private constructor for singleton pattern
   */
  private constructor() {}

  /**
   * Get the singleton instance of SideKit
   */
  static get shared(): SideKit {
    if (!SideKit.instance) {
      SideKit.instance = new SideKit();
    }
    return SideKit.instance;
  }

  /**
   * Whether configure() has finished loading persisted state. Until it has, `authUser`
   * is null because nothing has been restored yet, which is indistinguishable from being
   * signed out — consumers that act on signed-out state must wait for this.
   */
  get isConfigured(): boolean {
    return this._isConfigured;
  }

  /**
   * Configure the SideKit SDK with your API key and options.
   *
   * This method must be called before using any other SDK features. It initializes
   * the SDK, loads cached settings, checks version compliance, and sets up lifecycle tracking.
   */
  async configure(apiKey: string, options?: ConfigOptions): Promise<void> {
    // Validate API key before touching existing state, so a rejected
    // reconfigure leaves a configured SDK intact.
    if (!apiKey || apiKey.trim().length === 0) {
      throw new Error('API key is required');
    }

    if (this._isConfigured) {
      log('SDK already configured, reconfiguring...');
      this.cleanup();
    }

    // Set verbose logging
    if (options?.verbose !== undefined) {
      setVerbose(options.verbose);
    }

    log(`Configuring SideKit SDK`);

    // Initialize dependencies
    this.settingsStore = new SettingsStore();
    this.meerkat = new Meerkat(apiKey);
    this.authAgent = new AuthAgent(apiKey);

    // Load analytics enabled state
    this._isAnalyticsEnabled = await this.settingsStore.isAnalyticsEnabled();

    // Restore a persisted end-user session, dropping it if it has expired.
    await this.restoreAuthSession();

    // Check for first launch
    const isFirstLaunch = await this.settingsStore.isFirstLaunch();
    if (isFirstLaunch) {
      log('First launch detected');
    }

    // Subscribe to lifecycle events
    this.lifecycleUnsubscribe = subscribeToLifecycle(
      () => this.handleForeground(),
      () => this.handleBackground()
    );

    // Configured once persisted state is loaded: auth state is now truthful, so tell
    // subscribers before the network calls below.
    this._isConfigured = true;
    this.notifyListeners();

    // Send first launch signal after configuration is complete
    if (isFirstLaunch) {
      this.sendSignals([{ key: '_first_launch' }]);
      await this.settingsStore.markLaunched();
    }

    // Perform initial version check
    await this.checkVersionCompliance();

    // Fetch feature flags (network + cache fallback)
    await this.refreshFlags();

    // Send app open signal
    this.sendSignals([{ key: '_app_open' }]);

    // Flush a registerForPush that landed while configuring (fire-and-forget).
    // After restoreAuthSession, so a restored session binds its user.
    if (this._pushRegistrationPending) {
      this._pushRegistrationPending = false;
      this.performPushRegistration().catch((err) =>
        error('Deferred push registration failed', err)
      );
    }

    log('SDK configuration complete');
  }

  /**
   * Send custom analytics events.
   */
  sendSignals(signals: Array<{ key: string; value?: string }>): void {
    if (!this._isConfigured) {
      error('SDK not configured. Call configure() first.');
      return;
    }

    if (!this._isAnalyticsEnabled) {
      log(`Analytics disabled, skipping ${signals.length} signal(s)`);
      return;
    }

    const signalObjects = signals.map(
      (s) => new Signal(s.key, s.value || '').toJSON()
    );

    signals.forEach((s) => {
      log(`Sending signal: ${s.key}${s.value ? ` = ${s.value}` : ''}`);
    });

    // Send signals asynchronously (fire and forget)
    this.meerkat.sendSignals(signalObjects).catch((err) => {
      error('Failed to send signals', err);
    });
  }

  /**
   * Submit user feedback to SideKit. Device metadata (OS, app version, locale, device
   * model) is attached automatically.
   *
   * If `endUserId` is omitted it defaults to the signed-in user's id (when authenticated),
   * so feedback is attributed to the current user without extra wiring. Unlike analytics
   * signals, feedback is sent regardless of the analytics-enabled setting.
   *
   * Resolves to true when the feedback was accepted, false otherwise (never throws).
   */
  async sendFeedback(
    feedbackText: string,
    options?: { endUserId?: string; userAttributes?: Record<string, string> }
  ): Promise<boolean> {
    const endUserId = options?.endUserId ?? this._authUser?.id ?? undefined;
    return this.meerkat.sendFeedback(
      feedbackText,
      endUserId,
      options?.userAttributes
    );
  }

  /**
   * Get whether analytics tracking is currently enabled
   */
  get isAnalyticsEnabled(): boolean {
    return this._isAnalyticsEnabled;
  }

  /**
   * Enable or disable analytics tracking
   */
  set isAnalyticsEnabled(enabled: boolean) {
    if (!this._isConfigured) {
      error('SDK not configured. Call configure() first.');
      return;
    }

    this._isAnalyticsEnabled = enabled;

    this.settingsStore.setAnalyticsEnabled(enabled).catch((err) => {
      error('Failed to persist analytics enabled state', err);
    });

    log(`Analytics ${enabled ? 'enabled' : 'disabled'}`);
    this.notifyListeners();
  }

  // ------------- //
  // FEATURE FLAGS //
  // ------------- //

  /**
   * All feature flags and config entries fetched from the server. Populated on
   * configure() and refreshFlags().
   */
  get flags(): FeatureFlag[] {
    return this._flags;
  }

  /**
   * Get the boolean value of a feature flag, or `defaultValue` if the key doesn't exist
   * or isn't a boolean flag.
   */
  flag(key: string, defaultValue = false): boolean {
    const found = this._flags.find((f) => f.key === key);
    if (!found || !found.isFlag || typeof found.value !== 'boolean') {
      return defaultValue;
    }
    return found.value;
  }

  /**
   * Get the string value of a config entry, or `defaultValue` if the key doesn't exist
   * or isn't a string config entry.
   */
  config(key: string, defaultValue = ''): string {
    const found = this._flags.find((f) => f.key === key);
    if (!found || found.isFlag || typeof found.value !== 'string') {
      return defaultValue;
    }
    return found.value;
  }

  /**
   * Fetch the latest feature flags from the server, falling back to the cached set on
   * failure. Updates `flags` and notifies listeners.
   */
  async refreshFlags(): Promise<void> {
    // Guarded here (not just in Meerkat) so an early call can't populate flags
    // from a stale cache before configure() has run.
    if (!this._isConfigured) {
      error('SDK not configured. Call configure() first.');
      return;
    }

    const fetched = await this.meerkat.getFlags();
    if (fetched) {
      this._flags = fetched;
      await this.settingsStore.setCachedFlags(fetched);
      log(`Fetched ${fetched.length} flags from server`);
      this.notifyListeners();
      return;
    }

    // Network/API failure — fall back to cached flags.
    const cached = await this.settingsStore.getCachedFlags();
    if (cached) {
      this._flags = cached;
      log(`Using ${cached.length} cached flags (server unavailable)`);
      this.notifyListeners();
    }
  }

  // ---- //
  // PUSH //
  // ---- //

  /**
   * Register this device for push notifications. Opt-in and explicit — the SDK never
   * registers on its own. Call it only after your app has decided this user should
   * receive push (typically right after the OS notification-permission grant), then on
   * every launch: re-registration is how the server knows the device is still alive.
   *
   * Pass the NATIVE device token — the raw APNs token on iOS, the FCM registration
   * token on Android — not an Expo push token (`ExponentPushToken[...]` is rejected).
   *
   * When an end user is signed in the registration is bound to them for targeted
   * sends; the SDK re-binds automatically on later sign-in and unbinds on logout.
   *
   * Safe to call before configure() finishes — the registration is queued and
   * performed the moment configuration completes (resolves true when queued).
   *
   * `environment` (iOS only) picks the APNs host the server delivers through. By
   * default it's read from the build's provisioning type (development/simulator →
   * sandbox, TestFlight/App Store/ad-hoc → production), which matches how the token
   * was minted; override it only for exotic signing setups.
   */
  async registerForPush(
    deviceToken: string,
    options?: { environment?: 'production' | 'sandbox' }
  ): Promise<boolean> {
    if (!deviceToken || deviceToken.trim().length === 0) {
      error('registerForPush: deviceToken is required');
      return false;
    }
    if (deviceToken.startsWith('ExponentPushToken')) {
      error(
        'registerForPush: got an Expo push token — pass the native device token instead ' +
          '(expo-notifications: getDevicePushTokenAsync(), not getExpoPushTokenAsync())'
      );
      return false;
    }

    this._pushToken = deviceToken;
    this._pushEnvironment = options?.environment ?? (await getApnsEnvironment());

    if (!this._isConfigured) {
      log('registerForPush called before configure() — deferred until configuration completes');
      this._pushRegistrationPending = true;
      return true;
    }
    return this.performPushRegistration();
  }

  /**
   * Register the stashed token with the current auth state. Shared by the direct
   * call, the deferred-at-configure flush, and the sign-in re-bind.
   */
  private async performPushRegistration(): Promise<boolean> {
    if (!this._pushToken) {
      return false;
    }
    return this.meerkat.registerPushDevice({
      deviceToken: this._pushToken,
      environment: this._pushEnvironment,
      sessionToken: this._sessionToken,
    });
  }

  /**
   * Re-register the known device token after auth changes (sign-in binds the user,
   * and registering with a Bearer is the only way to bind). Fire-and-forget.
   */
  private rebindPushToken(): void {
    if (!this._pushToken) {
      return;
    }
    this.performPushRegistration().catch((err) =>
      error('Failed to re-bind push registration', err)
    );
  }

  // ---- //
  // AUTH //
  // ---- //

  /** The currently signed-in end user, or null when signed out. */
  get authUser(): AuthUser | null {
    return this._authUser;
  }

  /** True when an end user is signed in (and the session hasn't expired). */
  get isAuthenticated(): boolean {
    return this._sessionToken !== null;
  }

  /** The opaque session token for the signed-in user, or null. Treat as a credential. */
  get sessionToken(): string | null {
    return this._sessionToken;
  }

  /**
   * Start signing a user in: send a one-time passcode to an identifier on the given
   * channel, then complete with verifyOtp. `channel` defaults to 'phone' (E.164); pass
   * 'email' to email a 6-digit code instead. Passwordless, so the same call signs up a new
   * user and signs in an existing one. Returns the requestId to pass to verifyOtp, or an
   * error code ('rate_limited', 'invalid_identifier', 'invalid_phone', 'invalid_email', etc.).
   */
  async signIn(
    identifier: string,
    options?: { channel?: AuthChannel; inviteCode?: string }
  ): Promise<AuthResult<AuthOtpResponse>> {
    return this.authAgent.signIn(
      options?.channel ?? 'phone',
      identifier,
      options?.inviteCode
    );
  }

  /**
   * Verify an OTP code. Pass the same identifier/channel used in signIn (channel
   * defaults to 'phone'). On success the session + user are persisted, auth state is
   * updated, and listeners are notified; returns the signed-in user plus `isNewUser`
   * (true when this verify created the account).
   */
  async verifyOtp(params: {
    requestId: string;
    identifier: string;
    channel?: AuthChannel;
    code: string;
  }): Promise<AuthResult<SignInResult>> {
    const result = await this.authAgent.verifyOtp({
      requestId: params.requestId,
      channel: params.channel ?? 'phone',
      identifier: params.identifier,
      code: params.code,
    });
    if (!result.ok) {
      return result;
    }

    const { sessionToken, expiresAt, user, newUser } = result.data;
    await this.applyAuthSession(sessionToken, user, expiresAt);
    this.rebindPushToken(); // bind the push registration to the now-signed-in user
    log(`Signed in as ${user.id} (newUser: ${newUser})`);
    return { ok: true, data: { user, isNewUser: newUser } };
  }

  /**
   * Set the signed-in user's handle. On success the local user is updated and listeners
   * notified. Returns 'handle_taken' (409) on conflict, 'unauthorized' if signed out.
   */
  async setHandle(handle: string): Promise<AuthResult<{ handle: string }>> {
    if (!this._sessionToken) {
      return { ok: false, error: 'unauthorized', status: 401 };
    }

    const result = await this.authAgent.setHandle(this._sessionToken, handle);
    if (result.ok && this._authUser) {
      this._authUser = { ...this._authUser, handle: result.data.handle };
      await this.persistCurrentSession();
      this.notifyListeners();
    }
    return result;
  }

  /**
   * Attach a recovery email to the signed-in user. It's stored unverified, so it does NOT
   * let them sign in by email to this account — an email sign-in only reaches an account
   * that signed up with that email. Read-only for local state (AuthUser has no email).
   * Fails with 'email_taken' (another account signed up with it), 'login_email_locked'
   * (the user signed up with email, which can't be changed here), 'invalid_email', or
   * 'unauthorized' if signed out.
   */
  async setEmail(email: string): Promise<AuthResult<{ email: string }>> {
    if (!this._sessionToken) {
      return { ok: false, error: 'unauthorized', status: 401 };
    }

    return this.authAgent.setEmail(this._sessionToken, email);
  }

  /**
   * Resolve a handle to its user within this app (for social features like adding a
   * friend by handle). Read-only — does not touch local auth state. Returns the user
   * on success, 'user_not_found' (404) if no one has claimed that handle, or
   * 'unauthorized' if signed out.
   */
  async lookupHandle(handle: string): Promise<AuthResult<AuthUser>> {
    if (!this._sessionToken) {
      return { ok: false, error: 'unauthorized', status: 401 };
    }

    return this.authAgent.lookupHandle(this._sessionToken, handle);
  }

  /**
   * Sign out. Revokes the session server-side (best-effort) and always clears local auth
   * state — a network failure still signs the user out locally.
   */
  async logout(): Promise<void> {
    const token = this._sessionToken;
    if (token) {
      await this.authAgent.logout(token); // best-effort; revoke is idempotent
    }
    // Unbind the push registration from the user (best-effort). The device keeps
    // receiving broadcasts; the token is kept so a later sign-in re-binds it.
    if (this._pushToken) {
      this.meerkat
        .unregisterPushDevice(this._pushToken)
        .catch((err) => error('Failed to unbind push registration', err));
    }
    this._authUser = null;
    this._sessionToken = null;
    this._sessionExpiresAt = null;
    await this.settingsStore.clearAuthSession();
    log('Signed out');
    this.notifyListeners();
  }

  /**
   * Restore a persisted session on configure. An expired session is dropped.
   */
  private async restoreAuthSession(): Promise<void> {
    const session = await this.settingsStore.getAuthSession();
    if (!session) {
      return;
    }
    if (session.expiresAt <= nowSeconds()) {
      log('Stored session expired, clearing');
      await this.settingsStore.clearAuthSession();
      return;
    }
    this._sessionToken = session.token;
    this._authUser = session.user;
    this._sessionExpiresAt = session.expiresAt;
    log(`Restored session for ${session.user.id}`);
  }

  /**
   * Set the in-memory session, persist it, and notify listeners.
   */
  private async applyAuthSession(
    token: string,
    user: AuthUser,
    expiresAt: number
  ): Promise<void> {
    this._sessionToken = token;
    this._authUser = user;
    this._sessionExpiresAt = expiresAt;
    await this.settingsStore.setAuthSession({ token, user, expiresAt });
    this.notifyListeners();
  }

  /**
   * Re-persist the current session (e.g. after the handle changes).
   */
  private async persistCurrentSession(): Promise<void> {
    if (
      this._sessionToken &&
      this._authUser &&
      this._sessionExpiresAt !== null
    ) {
      await this.settingsStore.setAuthSession({
        token: this._sessionToken,
        user: this._authUser,
        expiresAt: this._sessionExpiresAt,
      });
    }
  }

  /**
   * Subscribe to SDK state changes.
   *
   * The listener will be called whenever SDK state changes (e.g., when update
   * screen state changes, gate information is updated, or analytics is toggled).
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Notify all listeners of state changes
   */
  private notifyListeners(): void {
    this.listeners.forEach((listener) => {
      try {
        listener();
      } catch (err) {
        error('Error in state change listener', err);
      }
    });
  }

  /**
   * Handle app foreground event
   */
  private handleForeground(): void {
    if (!this._isConfigured) {
      return;
    }

    log('App foregrounded');
    this.sendSignals([{ key: '_app_open' }]);
    this.checkVersionCompliance().catch((err) => {
      error('Version compliance check failed', err);
    });
  }

  /**
   * Handle app background event
   */
  private handleBackground(): void {
    if (!this._isConfigured) {
      return;
    }

    log('App backgrounded');
    // Note: iOS SDK doesn't flush on background, but we could add it here
  }

  /**
   * Check version compliance
   */
  private async checkVersionCompliance(): Promise<void> {
    log('Checking version compliance...');

    // Get old cached gate BEFORE fetching new one (to detect if gate has changed)
    const oldCachedGate = await this.settingsStore.getCachedGateInformation();

    // Fetch gate information (network + cache fallback)
    const gateInfo = await this.fetchGateInformation();
    if (!gateInfo) {
      log('No gate information available');
      return;
    }

    // Check if current version is blocked
    const isBlocked = gateInfo.isBlocked();

    if (!isBlocked) {
      // Not blocked - update state and return
      log('Version is compliant');
      this.showUpdateScreen = false;
      this.gateInformation = gateInfo;
      this.notifyListeners();
      return;
    }

    // Determine gate type
    const gateType = gateInfo.blockingGateType();
    log(`Version is blocked (gate type: ${gateType})`);

    // Check if this is a new gate (lastGateUpdate changed)
    const isNewGate =
      !oldCachedGate || oldCachedGate.lastGateUpdate !== gateInfo.lastGateUpdate;

    // Apply presentation logic
    if (gateType === 0) {
      // Forced gates: always show
      log('Showing forced update gate');
      this.showGate(gateInfo);
    } else if (isNewGate) {
      // Dismissible/modal gates: show only if new
      log('Showing dismissible/modal update gate (new gate)');
      this.showGate(gateInfo);
    } else {
      // Already shown this dismissible gate, don't show again
      log('Dismissible gate already shown, skipping');
      this.showUpdateScreen = false;
      this.gateInformation = gateInfo;
      this.notifyListeners();
    }
  }

  /**
   * Show update gate
   */
  private showGate(gateInfo: GateInformation): void {
    this.showUpdateScreen = true;
    this.gateInformation = gateInfo;
    this.notifyListeners();

    // Send _gate_enforced signal
    this.sendSignals([
      { key: '_gate_enforced', value: getAppVersion() || undefined },
    ]);

    // Cache gate information
    this.settingsStore.setCachedGateInformation(gateInfo).catch((err) => {
      error('Failed to cache gate information', err);
    });
  }

  /**
   * Fetch gate information (network + cache fallback)
   */
  private async fetchGateInformation(): Promise<GateInformation | null> {
    // Try to fetch from API
    const gateInfo = await this.meerkat.getGateInformation();

    if (gateInfo) {
      // Cache successful response
      await this.settingsStore.setCachedGateInformation(gateInfo);
      return gateInfo;
    }

    // Fallback to cache
    log('API fetch failed, falling back to cache');
    return await this.settingsStore.getCachedGateInformation();
  }

  /**
   * Manually dismiss the update gate (for dismissible gates)
   */
  dismissUpdateGate(): void {
    if (!this._isConfigured) {
      error('SDK not configured');
      return;
    }

    if (!this.showUpdateScreen) {
      log('Update gate not shown');
      return;
    }

    // Only allow dismissing dismissible/modal gates
    if (this.gateInformation) {
      if (this.gateInformation.isDismissible()) {
        log('Dismissing update gate');
        this.showUpdateScreen = false;
        this.notifyListeners();
      } else {
        log('Cannot dismiss forced update gate');
      }
    }
  }

  /**
   * Cleanup resources
   */
  private cleanup(): void {
    if (this.lifecycleUnsubscribe) {
      this.lifecycleUnsubscribe();
      this.lifecycleUnsubscribe = undefined;
    }
  }

  /**
   * Reset SDK (for testing)
   */
  reset(): void {
    this.cleanup();
    this._isConfigured = false;
    this.settingsStore = new SettingsStore();
    this.meerkat = new Meerkat();
    this.authAgent = new AuthAgent();
    this.showUpdateScreen = false;
    this.gateInformation = null;
    this._isAnalyticsEnabled = true;
    this._flags = [];
    this._authUser = null;
    this._sessionToken = null;
    this._sessionExpiresAt = null;
    this._pushToken = null;
    this._pushEnvironment = 'production';
    this._pushRegistrationPending = false;
    this.listeners.clear();
    log('SDK reset');
  }
}
