#!/usr/bin/env node
/**
 * Проверяет, что `src-tauri/gen/android` содержит все правки HeliWatch
 * (маркеры HW:PATCH, compileSdk, манифест, MainActivity, ассеты, иконки)
 * и что версии синхронизированы. Падает с кодом 1, если что-то потеряно.
 */
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { androidVersionCode } from './android-version.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const genAndroid = path.join(root, 'src-tauri', 'gen', 'android');
const appDir = path.join(genAndroid, 'app');
const mainDir = path.join(appDir, 'src', 'main');
const resDir = path.join(mainDir, 'res');

const failures = [];
const warnings = [];
const checks = [];

function check(label, condition, detail = '') {
  if (condition) {
    checks.push(label);
  } else {
    failures.push(detail ? `${label}: ${detail}` : label);
  }
}

async function readText(filePath) {
  return (await readFile(filePath, 'utf8')).replace(/\r\n/g, '\n');
}

async function readOptional(filePath) {
  try {
    return await readText(filePath);
  } catch {
    return null;
  }
}

async function exists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function checkVersion() {
  const packageJson = JSON.parse(await readText(path.join(root, 'package.json')));
  const tauriConf = JSON.parse(await readText(path.join(root, 'src-tauri', 'tauri.conf.json')));
  const cargo = await readText(path.join(root, 'src-tauri', 'Cargo.toml'));
  const pluginCargo = await readText(
    path.join(root, 'src-tauri', 'plugins', 'heliwatch', 'Cargo.toml'),
  );
  const cargoVersion = cargo.match(/\[package\][\s\S]*?\nversion\s*=\s*"([^"]+)"/)?.[1];
  const pluginVersion = pluginCargo.match(/\[package\][\s\S]*?\nversion\s*=\s*"([^"]+)"/)?.[1];

  check('package.json version задан', Boolean(packageJson.version));
  check(
    'версия package.json = tauri.conf.json',
    packageJson.version === tauriConf.version,
    `${packageJson.version} != ${tauriConf.version}`,
  );
  check(
    'версия package.json = Cargo.toml',
    packageJson.version === cargoVersion,
    `${packageJson.version} != ${cargoVersion}`,
  );
  check(
    'версия package.json = плагин Cargo.toml',
    packageJson.version === pluginVersion,
    `${packageJson.version} != ${pluginVersion}`,
  );

  const expectedCode = androidVersionCode(packageJson.version);
  check('версия подходит для APK/OTA (X.Y.Z, Y и Z от 0 до 99)', expectedCode !== null);
  check(
    `bundle.android.versionCode = ${expectedCode}`,
    expectedCode !== null && tauriConf.bundle?.android?.versionCode === expectedCode,
    `сейчас ${tauriConf.bundle?.android?.versionCode}`,
  );
}

async function checkGradle() {
  const buildGradle = await readOptional(path.join(appDir, 'build.gradle.kts'));
  if (!buildGradle) {
    failures.push('app/build.gradle.kts отсутствует — нужен pnpm tauri android init');
    return;
  }
  check('compileSdk = 36', /compileSdk\s*=\s*36\b/.test(buildGradle));
  check('targetSdk = 36', /targetSdk\s*=\s*36\b/.test(buildGradle));
  check('minSdk = 26', /minSdk\s*=\s*26\b/.test(buildGradle));

  const settings = await readOptional(path.join(genAndroid, 'settings.gradle'));
  check('settings.gradle на месте', settings !== null);

  // Tauri CLI генерирует эти файлы из cargo metadata перед сборкой Gradle.
  const tauriSettings = await readOptional(path.join(genAndroid, 'tauri.settings.gradle'));
  if (tauriSettings) {
    check(
      'tauri.settings.gradle содержит плагин heliwatch',
      tauriSettings.includes('tauri-plugin-heliwatch'),
    );
  } else {
    warnings.push(
      'tauri.settings.gradle ещё не создан: появится на первой сборке Tauri (CLI подключает плагин сам)',
    );
  }

  const tauriBuild = await readOptional(path.join(genAndroid, 'tauri.build.gradle.kts'));
  check(
    'app/build.gradle.kts подключает Kotlin-плагин',
    buildGradle.includes('tauri-plugin-heliwatch'),
  );
  check(
    'release APK использует отдельный ключ подписи',
    buildGradle.includes('HW:PATCH:RELEASE-SIGNING:BEGIN') &&
      buildGradle.includes('HELIWATCH_SIGNING_') &&
      !buildGradle.includes('signingConfigs.getByName("debug")'),
    'выполните pnpm android:patch',
  );
  if (tauriBuild) {
    check(
      'tauri.build.gradle.kts или app/build.gradle.kts подключает плагин',
      tauriBuild.includes('tauri-plugin-heliwatch') ||
        buildGradle.includes(':tauri-plugin-heliwatch'),
    );
  }
}

async function checkManifest() {
  const manifest = await readOptional(path.join(mainDir, 'AndroidManifest.xml'));
  if (!manifest) {
    failures.push('AndroidManifest.xml отсутствует');
    return;
  }
  check('маркер HW:PATCH:ACTIVITY', manifest.includes('<!-- HW:PATCH:ACTIVITY -->'));
  const configChanges = manifest.match(/android:configChanges="([^"]*)"/)?.[1] ?? '';
  check(
    'configChanges содержит density/orientation/screenSize',
    ['density', 'orientation', 'screenSize', 'smallestScreenSize'].every((flag) =>
      configChanges.split('|').includes(flag),
    ),
    configChanges,
  );
  check(
    'windowSoftInputMode=adjustResize',
    manifest.includes('android:windowSoftInputMode="adjustResize"'),
  );
  check('resizeableActivity=true', manifest.includes('android:resizeableActivity="true"'));
  check(
    'supportsPictureInPicture=true (этап 4)',
    manifest.includes('android:supportsPictureInPicture="true"'),
    'без этого enterPictureInPictureMode бросает IllegalStateException',
  );
  check('scheme heliwatch объявлен', /<data\s+android:scheme="heliwatch"/.test(manifest));
  check('label приложения = app_name', manifest.includes('android:label="@string/app_name"'));
}

async function checkMainActivity() {
  const filePath = path.join(mainDir, 'java', 'dev', 'heliwatch', 'app', 'MainActivity.kt');
  const content = await readOptional(filePath);
  if (!content) {
    failures.push('MainActivity.kt отсутствует');
    return;
  }
  check('импорт HeliWatchBridge', content.includes('import dev.heliwatch.HeliWatchBridge'));
  check(
    'маркеры HW:PATCH:MAIN',
    content.includes('// HW:PATCH:MAIN:BEGIN') && content.includes('// HW:PATCH:MAIN:END'),
  );
  check('вызов HeliWatchBridge.install(this)', content.includes('HeliWatchBridge.install(this)'));
  check(
    'маркеры HW:PATCH:INTENT',
    content.includes('// HW:PATCH:INTENT:BEGIN') && content.includes('// HW:PATCH:INTENT:END'),
  );
  check(
    'onNewIntent → HeliWatchBridge.handleIntent',
    content.includes('override fun onNewIntent(') &&
      content.includes('HeliWatchBridge.handleIntent(intent)'),
  );
  check(
    'маркеры HW:PATCH:PIP',
    content.includes('// HW:PATCH:PIP:BEGIN') && content.includes('// HW:PATCH:PIP:END'),
  );
  check(
    'onUserLeaveHint → HeliWatchBridge (PiP на Android 11 и ниже)',
    content.includes('override fun onUserLeaveHint()') &&
      content.includes('HeliWatchBridge.onUserLeaveHint()'),
  );
  check(
    'onPictureInPictureModeChanged → HeliWatchBridge',
    content.includes('override fun onPictureInPictureModeChanged(') &&
      content.includes('HeliWatchBridge.onPictureInPictureModeChanged('),
  );
  check(
    'маркеры HW:PATCH:LIFECYCLE',
    content.includes('// HW:PATCH:LIFECYCLE:BEGIN') &&
      content.includes('// HW:PATCH:LIFECYCLE:END'),
  );
  check(
    'onPause сохраняет воспроизведение до super и будит WebView после',
    /onActivityPauseBeforeSuper\(\)\s+super\.onPause\(\)\s+HeliWatchBridge\.onActivityPauseAfterSuper\(\)/.test(content),
    'без этого Tauri-WebView может остановиться в PiP',
  );
  check(
    'onStop после super будит WebView (этап 8)',
    content.includes('HeliWatchBridge.onActivityStopAfterSuper()'),
  );
}

async function checkResources() {
  const strings = await readOptional(path.join(resDir, 'values', 'strings.xml'));
  check('strings: app_name = HeliWatch', strings?.includes('>HeliWatch<') ?? false);
  const branding = await readOptional(path.join(resDir, 'values', 'hw_branding.xml'));
  check('hw_branding.xml с цветами', branding?.includes('hw_icon_background') ?? false);
  const theme = await readOptional(path.join(resDir, 'values', 'themes.xml'));
  check('тёмная тема Material3', theme?.includes('Theme.Material3.Dark.NoActionBar') ?? false);
  check('windowBackground темы', theme?.includes('android:windowBackground') ?? false);
  const adaptive = await readOptional(
    path.join(resDir, 'mipmap-anydpi-v26', 'ic_launcher.xml'),
  );
  check('адаптивная иконка ic_launcher', adaptive?.includes('<adaptive-icon') ?? false);
  const foreground = await readOptional(
    path.join(resDir, 'drawable', 'hw_icon_foreground.xml'),
  );
  check('вектор foreground иконки', foreground?.includes('<vector') ?? false);
}

async function checkAssets() {
  const names = ['blank.html', 'test-page.html', 'test-video.mp4'];
  for (const name of names) {
    const source = path.join(root, 'public', name);
    const target = path.join(appDir, 'src', name === 'blank.html' ? 'main' : 'debug', 'assets', name);
    if (!(await exists(source))) {
      failures.push(`public/${name} отсутствует`);
      continue;
    }
    if (!(await exists(target))) {
      failures.push(`ассет ${name} не скопирован в gen/android/app/src/main/assets`);
      continue;
    }
    const [sourceBytes, targetBytes] = await Promise.all([
      readFile(source),
      readFile(target),
    ]);
    check(`ассет ${name} синхронизирован`, sha256(sourceBytes) === sha256(targetBytes));
    if (name !== 'blank.html') {
      check(`${name} не входит в release`, !(await exists(path.join(mainDir, 'assets', name))));
    }
  }
}

async function checkPlugin() {  const pluginRoot = path.join(root, 'src-tauri', 'plugins', 'heliwatch');
  const required = [
    'Cargo.toml',
    'build.rs',
    'src/lib.rs',
    'android/build.gradle.kts',
    'android/src/main/AndroidManifest.xml',
    'android/src/main/java/dev/heliwatch/HeliWatchPlugin.kt',
    'android/src/main/java/dev/heliwatch/HeliWatchBridge.kt',
    'android/src/main/java/dev/heliwatch/HeliWatchContainer.kt',
    'android/src/main/java/dev/heliwatch/WebViewTapRouter.kt',
    'android/src/main/java/dev/heliwatch/SiteWebViewFactory.kt',
    'android/src/main/java/dev/heliwatch/SiteWebViewClient.kt',
    'android/src/main/java/dev/heliwatch/SiteChromeClient.kt',
    'android/src/main/java/dev/heliwatch/NativeBridge.kt',
    'android/src/main/java/dev/heliwatch/PageHook.kt',
    'android/src/main/java/dev/heliwatch/SessionState.kt',
    'android/src/main/java/dev/heliwatch/TimerGuard.kt',
    'android/src/main/java/dev/heliwatch/PiPController.kt',
    'android/src/main/java/dev/heliwatch/SessionNotification.kt',
    'android/src/main/java/dev/heliwatch/MediaSessionBridge.kt',
    'android/src/main/java/dev/heliwatch/SessionService.kt',
    'android/src/main/java/dev/heliwatch/MediaActionReceiver.kt',
    'android/src/main/res/drawable/hw_ic_stat.xml',
    'android/src/main/res/drawable/hw_ic_expand.xml',
    'permissions/default.toml',
  ];
  for (const relative of required) {
    check(`плагин: ${relative}`, await exists(path.join(pluginRoot, relative)));
  }

  const manifest = await readOptional(
    path.join(pluginRoot, 'android/src/main/AndroidManifest.xml'),
  );
  for (const permission of [
    'android.permission.INTERNET',
    'android.permission.RECORD_AUDIO',
    'android.permission.MODIFY_AUDIO_SETTINGS',
    'android.permission.WAKE_LOCK',
    'android.permission.FOREGROUND_SERVICE',
    'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
    'android.permission.FOREGROUND_SERVICE_MICROPHONE',
    'android.permission.POST_NOTIFICATIONS',
    'android.permission.READ_MEDIA_VIDEO',
    'android.permission.READ_MEDIA_IMAGES',
    'android.permission.READ_EXTERNAL_STORAGE',
    'android.permission.REQUEST_INSTALL_PACKAGES',
  ]) {
    check(`разрешение ${permission}`, manifest?.includes(permission) ?? false);
  }

  const updateCapability = JSON.parse(await readOptional(
    path.join(root, 'src-tauri', 'capabilities', 'android-app-update.json'),
  ) ?? 'null');
  check('OTA: команды доступны только локальному главному WebView на Android',
    updateCapability?.local === true && !updateCapability.remote && !updateCapability.windows &&
      updateCapability.webviews?.length === 1 && updateCapability.webviews[0] === 'main' &&
      updateCapability.platforms?.length === 1 && updateCapability.platforms[0] === 'android' &&
      ['heliwatch:allow-app-update-check', 'heliwatch:allow-app-update-install']
        .every((permission) => updateCapability.permissions?.includes(permission)));
  const otaPaths = await readOptional(path.join(pluginRoot, 'android/src/main/res/xml/hw_update_paths.xml'));
  const provider = manifest?.match(/<provider\s+android:name="dev\.heliwatch\.UpdateFileProvider"[^>]*>[\s\S]*?<\/provider>/)?.[0];
  check('OTA: закрытый FileProvider выдаёт только проверенный APK',
    (provider?.includes('android:exported="false"') ?? false) &&
      (provider?.includes('@xml/hw_update_paths') ?? false) &&
      (otaPaths?.match(/<\w[\w-]*-path\b[^>]*\/>/g)?.length === 1) &&
      (otaPaths?.includes('path="heliwatch-ota/ready/"') ?? false));

  const permissions = await readOptional(path.join(pluginRoot, 'permissions/default.toml'));
  check(
    'permissions: allow-register-listener',
    permissions?.includes('allow-register-listener') ?? false,
  );
  check('permissions: allow-site-regions', permissions?.includes('allow-site-regions') ?? false);

  const nativeBridge = await readOptional(
    path.join(pluginRoot, 'android/src/main/java/dev/heliwatch/NativeBridge.kt'),
  );
  check(
    'NativeBridge: @JavascriptInterface',
    nativeBridge?.includes('@JavascriptInterface') ?? false,
  );
  check(
    'NativeBridge: лимит 30/с',
    nativeBridge?.includes('MAX_MESSAGES_PER_WINDOW = 30') ?? false,
  );
  check('NativeBridge: лимит 4 КБ', nativeBridge?.includes('4096') ?? false);

  // Этап 4: foreground-сервис, уведомление, PiP и таймеры.
  const serviceManifest = manifest ?? '';
  for (const component of ['.SessionService', '.MediaActionReceiver']) {
    check(`манифест плагина: ${component}`, serviceManifest.includes(component));
  }
  check(
    'сервис: foregroundServiceType mediaPlayback|microphone',
    serviceManifest.includes('mediaPlayback|microphone'),
  );
  check('сервис: stopWithTask=true', serviceManifest.includes('android:stopWithTask="true"'));
  check(
    'uses-feature picture_in_picture (required=false)',
    serviceManifest.includes('android.software.picture_in_picture'),
  );

  for (const permission of [
    'allow-pip-update',
    'allow-pip-enter',
    'allow-session-start',
    'allow-session-update',
    'allow-session-stop',
    'allow-session-info',
    'allow-keep-screen-on',
  ]) {
    check(`permissions: ${permission}`, permissions?.includes(permission) ?? false);
  }

  const pip = await readOptional(
    path.join(pluginRoot, 'android/src/main/java/dev/heliwatch/PiPController.kt'),
  );
  check('PiP: setAutoEnterEnabled (Android 12+)', pip?.includes('setAutoEnterEnabled') ?? false);
  check('PiP: setSourceRectHint', pip?.includes('setSourceRectHint') ?? false);
  check('PiP: RemoteAction', pip?.includes('RemoteAction(') ?? false);
  check(
    'PiP: выход из окна при закрытии комнаты',
    pip?.includes('moveTaskToBack') ?? false,
  );
  check(
    'PiP: вход только при активной комнате',
    pip?.includes('SessionState.roomActive') ?? false,
  );
  const plugin = await readOptional(
    path.join(pluginRoot, 'android/src/main/java/dev/heliwatch/HeliWatchPlugin.kt'),
  );
  check('PiP: параметры ставятся из UI-потока', plugin?.includes('runOnUiThread') ?? false);
  check(
    'PiP: автовход только с источником и включённой настройкой',
    ['setAutoEnterEnabled(params.autoEnter)', 'SessionState.hasMedia', 'SessionState.pipEnabled']
      .every((token) => pip?.includes(token)),
  );

  const bridge = await readOptional(
    path.join(pluginRoot, 'android/src/main/java/dev/heliwatch/HeliWatchBridge.kt'),
  );
  check(
    'пикер фото не усыпляет комнату (этап 8)',
    bridge?.includes('fileChooserOpen') ?? false,
  );
  check('видеоплеер: иммерсивный режим', bridge?.includes('video-fullscreen-on') ?? false);
  check(
    'пробуждение WebView после super.onPause (этап 8)',
    bridge?.includes('onActivityPauseAfterSuper') ?? false,
  );

  const service = await readOptional(
    path.join(pluginRoot, 'android/src/main/java/dev/heliwatch/SessionService.kt'),
  );
  check('сервис: ServiceCompat.startForeground', service?.includes('ServiceCompat.startForeground') ?? false);
  check(
    'сервис: тип microphone после разрешения',
    service?.includes('FOREGROUND_SERVICE_TYPE_MICROPHONE') ?? false,
  );
  check('сервис: partial WakeLock', service?.includes('PARTIAL_WAKE_LOCK') ?? false);
  check('сервис: таймаут WakeLock', service?.includes('WAKE_TIMEOUT_MS') ?? false);

  const timerGuard = await readOptional(
    path.join(pluginRoot, 'android/src/main/java/dev/heliwatch/TimerGuard.kt'),
  );
  check('TimerGuard: resumeTimers', timerGuard?.includes('resumeTimers()') ?? false);
  check('TimerGuard: onResume WebView', timerGuard?.includes('view.onResume()') ?? false);
  check('TimerGuard: только при активной комнате', timerGuard?.includes('SessionState.roomActive') ?? false);

  const notification = await readOptional(
    path.join(pluginRoot, 'android/src/main/java/dev/heliwatch/SessionNotification.kt'),
  );
  check('уведомление: канал heliwatch_room', notification?.includes('heliwatch_room') ?? false);
  check('уведомление: кнопки addAction', notification?.includes('addAction(') ?? false);

  const receiver = await readOptional(
    path.join(pluginRoot, 'android/src/main/java/dev/heliwatch/MediaActionReceiver.kt'),
  );
  check('receiver: BroadcastReceiver', receiver?.includes(': BroadcastReceiver()') ?? false);
  check('receiver: PendingIntent на себя', receiver?.includes('PendingIntent.getBroadcast') ?? false);

  const container = await readOptional(
    path.join(pluginRoot, 'android/src/main/java/dev/heliwatch/HeliWatchContainer.kt'),
  );
  check(
    'контейнер: dispatchTouchEvent',
    container?.includes('override fun dispatchTouchEvent') ?? false,
  );
  check('контейнер: slop 6dp', container?.includes('6f * resources.displayMetrics.density') ?? false);
  check('контейнер: PiP блокирует касания', container?.includes('if (pipMode)') ?? false);
  check(
    'контейнер: WebView добавляются в attach, а не в конструкторе',
    !/init\s*\{[\s\S]*?addView\(\s*(siteWebView|tauriWebView)/.test(container ?? ''),
    'иначе Tauri-WebView с родителем даёт JNI abort',
  );
  check(
    'контейнер: React остаётся видимым и рисуется в PiP',
    container?.includes('tauriWebView.visibility = View.VISIBLE') &&
      container?.includes('tauriWebView.alpha = 1f') && !container?.includes('View.INVISIBLE'),
  );
}

async function checkNativeAlignment() {
  const config = await readOptional(path.join(root, '.cargo', 'config.toml'));
  check(
    '16-КБ выравнивание Android .so (.cargo/config.toml)',
    config?.includes('max-page-size=16384') ?? false,
    'без него Android 15/16 с 16-КБ страницами падает на dlopen',
  );
}

async function main() {
  if (!(await exists(genAndroid))) {
    process.stderr.write(
      '[android:doctor] src-tauri/gen/android не найден: выполните pnpm tauri android init && pnpm android:patch\n',
    );
    process.exitCode = 1;
    return;
  }

  await checkVersion();
  await checkGradle();
  await checkManifest();
  await checkMainActivity();
  await checkResources();
  await checkAssets();
  await checkPlugin();
  await checkNativeAlignment();

  for (const warning of warnings) {
    process.stdout.write(`[android:doctor] ВНИМАНИЕ: ${warning}\n`);
  }
  if (failures.length > 0) {
    process.stderr.write(`[android:doctor] Провалено проверок: ${failures.length}\n`);
    for (const failure of failures) {
      process.stderr.write(`  ✗ ${failure}\n`);
    }
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `[android:doctor] OK: ${checks.length} проверок пройдено, ${warnings.length} предупреждений\n`,
  );
}

main().catch((error) => {
  process.stderr.write(`[android:doctor] ОШИБКА: ${error.stack ?? error.message}\n`);
  process.exitCode = 1;
});
