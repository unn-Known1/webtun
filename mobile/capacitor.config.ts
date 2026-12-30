import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'io.github.unnknown1.webtun',
  appName: 'WebTun',
  webDir: 'www',
  server: {
    androidScheme: 'https',
    iosScheme: 'capacitor',
    // Intentionally omit wildcard allowNavigation ('*').
    // Runtime server origins are validated and bridged strictly by native code.
  },
  android: {
    allowMixedContent: false,
    webContentsDebuggingEnabled: false,
    backgroundColor: '#1a1b26',
  },
  ios: {
    contentInset: 'never',
    backgroundColor: '#1a1b26',
    limitsNavigationsToAppBoundDomains: false,
    preferredContentMode: 'mobile',
  },
  plugins: {
    // CRITICAL: Must remain false so global fetch/XHR streaming downloads,
    // ReadableStream readers, and upload progress are never patched.
    // The Host Launcher invokes CapacitorHttp.request() explicitly instead.
    CapacitorHttp: {
      enabled: false,
    },
    Keyboard: {
      // Single source of truth: public/js/terminal.js visualViewport engine
      // handles terminal resize with interactive-widget=resizes-content.
      resize: 'none',
      resizeOnFullScreen: false,
    },
    SplashScreen: {
      launchShowDuration: 1200,
      launchAutoHide: true,
      backgroundColor: '#1a1b26',
      showSpinner: false,
      androidScaleType: 'CENTER_CROP',
    },
    StatusBar: {
      style: 'DARK',
      backgroundColor: '#1a1b26',
      overlaysWebView: false,
    },
    LocalNotifications: {
      iconColor: '#7aa2f7',
    },
  },
};

export default config;
