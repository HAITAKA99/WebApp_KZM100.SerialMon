/**
 * serial-manager.js
 * Web Serial API の接続・自動再接続・データ受信管理、Screen Wake Lock、およびデモモード（シミュレータ）
 */

import { parsePacket } from './packet-parser.js';

// シリアル受信バッファサイズ: 64KB（デフォルト255Bでの一時負荷によるBufferOverrunErrorを防止）
export const SERIAL_BUFFER_SIZE = 65536;

const SERIAL_OPEN_OPTIONS = {
  baudRate: 9600,
  dataBits: 8,
  stopBits: 1,
  parity: 'none',
  bufferSize: SERIAL_BUFFER_SIZE
};

// ポート自体は開いたままストリーム再取得で復帰可能な非致命的シリアルエラー
const RECOVERABLE_READ_ERRORS = new Set([
  'BufferOverrunError',
  'FramingError',
  'ParityError',
  'BreakError'
]);

// 自動再接続のポーリングバックオフ間隔 (ms)
const RECONNECT_DELAYS_MS = [500, 1000, 2000, 3000, 5000];

export class SerialManager {
  constructor() {
    this.port = null;
    this.reader = null;
    this.readableStreamClosed = null;
    this.isConnected = false;
    this.isReconnecting = false;
    this.userDisconnectRequested = false;
    this.isDemoMode = false;
    this.demoTimer = null;

    // 自動再接続用のポート識別情報・タイマー管理
    this.targetPort = null;
    this.lastPortInfo = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this._reconnectInProgress = false;

    // Screen Wake Lock 管理
    this.wakeLockSentinel = null;

    // 環境イベントリスナー参照
    this._serialListenerAttached = false;
    this._visibilityListenerAttached = false;
    this._boundOnSerialConnect = (event) => {
      this._handleSerialConnectEvent(event);
    };
    this._boundOnVisibilityChange = () => {
      this._handleVisibilityChange();
    };

    // コールバック
    this.onPacketReceived = null;
    this.onStatusChange = null;
    this.onError = null;

    // デモ用内部状態
    this.demoState = {
      speed: 4.5,
      direction: 45,
      temperature: 22.5
    };
  }

  /**
   * ブラウザがWeb Serial APIをサポートしているか
   * @returns {boolean}
   */
  static isSupported() {
    return typeof navigator !== 'undefined' && 'serial' in navigator;
  }

  /**
   * シリアルポートを選択して接続する
   */
  async connect() {
    if (this.isDemoMode) {
      this.stopDemo();
    }

    if (!SerialManager.isSupported()) {
      throw new Error('お使いのブラウザはWeb Serial APIに対応していません。Google ChromeまたはMicrosoft Edgeをご利用ください。');
    }

    // 再接続待機中や以前のポートが残っていれば安全に停止・解放
    this._clearReconnectTimer();
    this.isReconnecting = false;
    if (this.port) {
      try {
        await this._closePortResources(this.port);
      } catch (e) {
        console.warn('Pre-connect disconnect warning:', e);
      }
    }

    try {
      this.userDisconnectRequested = false;
      this._updateStatus('requesting');

      // ユーザーにシリアルポートを選択させる
      const selectedPort = await navigator.serial.requestPort();

      const opened = await this._openPortAndStartLoop(selectedPort);
      if (!opened) {
        this.isConnected = false;
        this.port = null;
        this._updateStatus('disconnected');
      }
    } catch (err) {
      this.isConnected = false;
      this.isReconnecting = false;
      this.port = null;
      await this._releaseWakeLock();
      this._detachEnvironmentListeners();
      this._updateStatus('disconnected');
      if (err.name !== 'NotFoundError') { // ユーザーキャンセル以外のエラー
        if (this.onError) this.onError(err);
      }
      throw err;
    }
  }

  /**
   * シリアル接続を切断する（ユーザーによる明示的な切断・自動再接続の停止）
   */
  async disconnect() {
    if (this.isDemoMode) {
      this.stopDemo();
      return;
    }

    this.userDisconnectRequested = true;
    this._clearReconnectTimer();
    this._detachEnvironmentListeners();

    const hadActiveSession = this.isConnected || this.isReconnecting || Boolean(this.port);
    this.isConnected = false;
    this.isReconnecting = false;
    this.reconnectAttempt = 0;

    try {
      if (hadActiveSession) {
        await this._closePortResources(this.port);
      }
    } finally {
      this.reader = null;
      this.port = null;
      await this._releaseWakeLock();
      this._updateStatus('disconnected');
    }
  }

  /**
   * 指定したポートをオープンし、Wake Lock取得および受信ループを開始する
   * @param {SerialPort} port
   * @returns {Promise<boolean>}
   * @private
   */
  async _openPortAndStartLoop(port) {
    // ボーレート 9600bps、受信バッファ 64KB でポートを開く
    await port.open(SERIAL_OPEN_OPTIONS);

    // オープン待機中に手動切断やデモ切替が行われた場合は即クローズして中断
    if (this.userDisconnectRequested || this.isDemoMode) {
      try {
        await port.close();
      } catch (e) {}
      return false;
    }

    this.port = port;
    this.targetPort = port;
    if (typeof port.getInfo === 'function') {
      const info = port.getInfo();
      if (
        info &&
        (info.usbVendorId !== undefined ||
          info.usbProductId !== undefined ||
          info.bluetoothServiceClassId !== undefined)
      ) {
        this.lastPortInfo = { ...info };
      } else {
        this.lastPortInfo = null;
      }
    }

    this._clearReconnectTimer();
    this.isReconnecting = false;
    this.reconnectAttempt = 0;
    this.isConnected = true;

    this._attachEnvironmentListeners();
    await this._requestWakeLock();
    this._updateStatus('connected');

    // 受信ループ開始（非同期バックグラウンド実行）
    this._readLoop().catch((err) => {
      console.error('Unhandled read loop error:', err);
    });

    return true;
  }

  /**
   * リーダーとポートリソースを安全に解放・クローズする
   * @param {SerialPort|null} target
   * @private
   */
  async _closePortResources(target) {
    const reader = this.reader;
    this.reader = null;

    if (reader) {
      try {
        await reader.cancel();
      } catch (e) {
        console.warn('Reader cancel warning:', e);
      }
      try {
        reader.releaseLock();
      } catch (e) {
        console.warn('Reader releaseLock warning:', e);
      }
    }

    const portToClose = target || this.port;
    if (this.port === portToClose) {
      this.port = null;
    }

    if (portToClose) {
      try {
        await portToClose.close();
      } catch (e) {
        console.warn('Port close warning:', e);
      }
    }
  }

  /**
   * シリアルポートからの読み取りループ
   * pipeTo によるストリームロックを避け、素の TextDecoder と getReader で読み取りを行う
   * @private
   */
  async _readLoop() {
    const activePort = this.port;
    let textDecoder = new TextDecoder();
    let buffer = '';

    while (
      this.port === activePort &&
      activePort &&
      activePort.readable &&
      this.isConnected &&
      !this.userDisconnectRequested
    ) {
      let reader = null;
      try {
        reader = activePort.readable.getReader();
        this.reader = reader;
      } catch (err) {
        console.error('Failed to get readable stream reader:', err);
        break;
      }

      let recoverableStreamError = false;

      try {
        while (this.isConnected && !this.userDisconnectRequested && this.port === activePort) {
          const { value, done } = await reader.read();
          if (done) {
            // reader.cancel() またはストリーム終端
            break;
          }
          if (value) {
            buffer += textDecoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            // 最後の未完成の行を残す
            buffer = lines.pop();

            for (const line of lines) {
              if (line.trim()) {
                this._handleRawLine(line);
              }
            }
          }
        }
      } catch (readErr) {
        console.error('Serial read chunk error:', readErr);
        if (!this.isConnected || this.userDisconnectRequested || this.port !== activePort) {
          break;
        }
        if (readErr && RECOVERABLE_READ_ERRORS.has(readErr.name)) {
          recoverableStreamError = true;
        }
      } finally {
        if (reader) {
          try {
            reader.releaseLock();
          } catch (e) {}
          if (this.reader === reader) {
            this.reader = null;
          }
        }
      }

      if (!this.isConnected || this.userDisconnectRequested || this.port !== activePort) {
        break;
      }

      // 非致命的な一時エラーでストリームが継続可能な場合は少し待機して再開
      if (recoverableStreamError || activePort.readable) {
        buffer = '';
        textDecoder = new TextDecoder();
        await this._delay(150);
        if (!activePort.readable) {
          break;
        }
      } else {
        break;
      }
    }

    // ユーザーの手動切断ではなくループを抜けた場合（NetworkError等の瞬断）は自動再接続へ移行
    if (this.port === activePort && this.isConnected && !this.userDisconnectRequested) {
      await this._handleUnexpectedDisconnect(activePort);
    }
  }

  /**
   * 意図せぬ切断の検知と自動再接続待機への移行
   * @param {SerialPort} lostPort
   * @private
   */
  async _handleUnexpectedDisconnect(lostPort) {
    this.isConnected = false;
    await this._closePortResources(lostPort);

    if (this.userDisconnectRequested || this.isDemoMode) {
      await this._releaseWakeLock();
      this._detachEnvironmentListeners();
      this._updateStatus('disconnected');
      return;
    }

    this.isReconnecting = true;
    this.reconnectAttempt = 0;
    this._attachEnvironmentListeners();
    this._updateStatus('reconnecting');

    // 瞬断で既にポートが見えている場合に素早く復帰するため初回は短時間で試行
    this._scheduleReconnect(RECONNECT_DELAYS_MS[0]);
  }

  /**
   * 次回の自動再接続タイマーをスケジュール
   * @param {number} [explicitDelayMs]
   * @private
   */
  _scheduleReconnect(explicitDelayMs) {
    this._clearReconnectTimer();
    if (!this.isReconnecting || this.userDisconnectRequested || this.isDemoMode) {
      return;
    }

    const delayMs = explicitDelayMs !== undefined
      ? explicitDelayMs
      : RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._tryReconnectOnce();
    }, delayMs);
  }

  /**
   * 再接続タイマーをクリア
   * @private
   */
  _clearReconnectTimer() {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /**
   * 許可済みポート一覧から対象ポートを探して再オープンを1回試行する
   * @param {SerialPort} [hintPort] - connect イベント等で通知されたポート候補
   * @returns {Promise<boolean>}
   * @private
   */
  async _tryReconnectOnce(hintPort = null) {
    if (!this.isReconnecting || this.userDisconnectRequested || this.isDemoMode) {
      return false;
    }
    if (this._reconnectInProgress) {
      return false;
    }

    this._reconnectInProgress = true;
    try {
      const candidates = await this._findCandidatePorts(hintPort);

      for (const candidate of candidates) {
        if (!this.isReconnecting || this.userDisconnectRequested || this.isDemoMode) {
          return false;
        }
        try {
          const opened = await this._openPortAndStartLoop(candidate);
          if (opened) {
            console.log('Serial port auto-reconnected successfully.');
            return true;
          }
        } catch (openErr) {
          // デバイス再初期化中や他タブで使用中のポートの場合は次の候補または次回リトライへ
          console.debug('Auto-reconnect open attempt failed:', openErr && openErr.message ? openErr.message : openErr);
        }
      }
    } finally {
      this._reconnectInProgress = false;
    }

    if (this.isReconnecting && !this.userDisconnectRequested && !this.isDemoMode) {
      this.reconnectAttempt++;
      this._scheduleReconnect();
    }
    return false;
  }

  /**
   * 再接続候補のシリアルポート一覧を優先順で取得する
   * 1. connectイベントの通知ポート（識別情報一致時）
   * 2. 直前に接続していた同一 SerialPort インスタンス
   * 3. usbVendorId / usbProductId 等が一致する許可済み未オープンポート
   * @param {SerialPort|null} hintPort
   * @returns {Promise<SerialPort[]>}
   * @private
   */
  async _findCandidatePorts(hintPort = null) {
    let grantedPorts = [];
    if (SerialManager.isSupported() && typeof navigator.serial.getPorts === 'function') {
      try {
        grantedPorts = (await navigator.serial.getPorts()) || [];
      } catch (err) {
        console.warn('Failed to enumerate granted serial ports:', err);
      }
    }

    const candidates = [];
    const addCandidate = (p) => {
      if (!p || candidates.includes(p)) return;
      // 既にこのタブ内でオープン済みのストリームを持つポートは除外
      if (p.readable || p.writable) return;
      candidates.push(p);
    };

    if (hintPort && (hintPort === this.targetPort || this._isMatchingPortInfo(hintPort))) {
      addCandidate(hintPort);
    }

    if (this.targetPort && grantedPorts.includes(this.targetPort)) {
      addCandidate(this.targetPort);
    }

    for (const p of grantedPorts) {
      if (this._isMatchingPortInfo(p)) {
        addCandidate(p);
      }
    }

    // USB VID/PID を持たないシリアルポート環境で許可済みポートが1つだけの場合のフォールバック
    if (candidates.length === 0 && !this.lastPortInfo && grantedPorts.length === 1) {
      addCandidate(grantedPorts[0]);
    }

    return candidates;
  }

  /**
   * ポートの識別情報が直前の接続ポートと一致するか判定
   * @param {SerialPort} port
   * @returns {boolean}
   * @private
   */
  _isMatchingPortInfo(port) {
    if (!port) return false;
    if (!this.lastPortInfo) return port === this.targetPort;
    if (typeof port.getInfo !== 'function') return port === this.targetPort;

    const info = port.getInfo();
    if (!info) return false;

    if (this.lastPortInfo.usbVendorId !== undefined || this.lastPortInfo.usbProductId !== undefined) {
      return (
        info.usbVendorId === this.lastPortInfo.usbVendorId &&
        info.usbProductId === this.lastPortInfo.usbProductId
      );
    }

    if (this.lastPortInfo.bluetoothServiceClassId !== undefined) {
      return info.bluetoothServiceClassId === this.lastPortInfo.bluetoothServiceClassId;
    }

    return false;
  }

  /**
   * navigator.serial の connect イベントハンドラ（USB再認識時の即時復帰）
   * @param {Event} event
   * @private
   */
  _handleSerialConnectEvent(event) {
    if (!this.isReconnecting || this.userDisconnectRequested || this.isDemoMode) {
      return;
    }
    const connectedPort = (event && (event.port || event.target)) || null;
    this._clearReconnectTimer();
    // OSドライバ側の準備完了をわずかに待ってから即時再接続試行
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._tryReconnectOnce(connectedPort);
    }, 100);
  }

  /**
   * タブ可視状態の変化ハンドラ（Wake Lock再取得 & 再接続待機中の即時チェック）
   * @private
   */
  _handleVisibilityChange() {
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') {
      return;
    }
    if (this.isConnected || this.isReconnecting) {
      this._requestWakeLock();
    }
    if (this.isReconnecting && !this.userDisconnectRequested && !this.isDemoMode) {
      this._clearReconnectTimer();
      this._tryReconnectOnce();
    }
  }

  /**
   * Web Serial の connect イベントおよび visibilitychange リスナーを登録
   * @private
   */
  _attachEnvironmentListeners() {
    if (
      !this._serialListenerAttached &&
      SerialManager.isSupported() &&
      typeof navigator.serial.addEventListener === 'function'
    ) {
      navigator.serial.addEventListener('connect', this._boundOnSerialConnect);
      this._serialListenerAttached = true;
    }

    if (
      !this._visibilityListenerAttached &&
      typeof document !== 'undefined' &&
      typeof document.addEventListener === 'function'
    ) {
      document.addEventListener('visibilitychange', this._boundOnVisibilityChange);
      this._visibilityListenerAttached = true;
    }
  }

  /**
   * 環境イベントリスナーを解除
   * @private
   */
  _detachEnvironmentListeners() {
    if (
      this._serialListenerAttached &&
      SerialManager.isSupported() &&
      typeof navigator.serial.removeEventListener === 'function'
    ) {
      navigator.serial.removeEventListener('connect', this._boundOnSerialConnect);
      this._serialListenerAttached = false;
    }

    if (
      this._visibilityListenerAttached &&
      typeof document !== 'undefined' &&
      typeof document.removeEventListener === 'function'
    ) {
      document.removeEventListener('visibilitychange', this._boundOnVisibilityChange);
      this._visibilityListenerAttached = false;
    }
  }

  /**
   * Screen Wake Lock を要求（省電力スリープによるシリアル切断を抑止）
   * @private
   */
  async _requestWakeLock() {
    if (
      typeof navigator === 'undefined' ||
      !('wakeLock' in navigator) ||
      !navigator.wakeLock ||
      typeof navigator.wakeLock.request !== 'function'
    ) {
      return;
    }
    if (typeof document !== 'undefined' && document.visibilityState && document.visibilityState !== 'visible') {
      return;
    }
    if (this.wakeLockSentinel && !this.wakeLockSentinel.released) {
      return;
    }

    try {
      const sentinel = await navigator.wakeLock.request('screen');
      if (!this.isConnected && !this.isReconnecting) {
        try {
          await sentinel.release();
        } catch (e) {}
        return;
      }
      this.wakeLockSentinel = sentinel;
      if (typeof sentinel.addEventListener === 'function') {
        sentinel.addEventListener('release', () => {
          if (this.wakeLockSentinel === sentinel) {
            this.wakeLockSentinel = null;
          }
        });
      }
    } catch (err) {
      // 非対応や省電力ポリシーによる拒否時はシリアル計測を妨げない
    }
  }

  /**
   * Screen Wake Lock を解放
   * @private
   */
  async _releaseWakeLock() {
    const sentinel = this.wakeLockSentinel;
    this.wakeLockSentinel = null;
    if (sentinel) {
      try {
        if (!sentinel.released) {
          await sentinel.release();
        }
      } catch (e) {}
    }
  }

  /**
   * 指定ミリ秒待機するヘルパー
   * @param {number} ms
   * @returns {Promise<void>}
   * @private
   */
  _delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * 1行の受信文字列を処理（UIコールバック例外がシリアルストリームへ波及しないよう隔離）
   * @private
   */
  _handleRawLine(line) {
    const packet = parsePacket(line);
    if (packet && this.onPacketReceived) {
      try {
        this.onPacketReceived(packet);
      } catch (err) {
        console.error('Packet handler error:', err);
      }
    }
  }

  /**
   * デモモード（シミュレータ）の開始
   */
  startDemo() {
    if (this.isConnected || this.isReconnecting) {
      this.disconnect();
    }
    this.isDemoMode = true;
    this._updateStatus('demo');

    // 1秒間隔でパケットを生成
    this.demoTimer = setInterval(() => {
      this._generateDemoPacket();
    }, 1000);
    // 即時1回目を発行
    this._generateDemoPacket();
  }

  /**
   * デモモードの停止
   */
  stopDemo() {
    if (this.demoTimer) {
      clearInterval(this.demoTimer);
      this.demoTimer = null;
    }
    this.isDemoMode = false;
    this._updateStatus('disconnected');
  }

  /**
   * デモパケットの生成
   * フォーマット: 00.0[m/s],000,+00.0
   * @private
   */
  _generateDemoPacket() {
    const s = this.demoState;

    let speedStr;
    let dirStr;
    let tempStr;

    // 低確率(1/80)でランダムにエラー（99.9）をシミュレート
    if (Math.random() < 0.0125) {
      speedStr = '99.9';
    } else {
      // 風速のランダムウォーク: 0.5〜18.0 m/s 程度
      const deltaSpeed = (Math.random() - 0.48) * 0.8;
      s.speed = Math.max(0.2, Math.min(28.0, s.speed + deltaSpeed));
      speedStr = s.speed.toFixed(1).padStart(4, '0');
    }

    // 風向のランダムウォーク: 0〜359度
    const deltaDir = (Math.random() - 0.5) * 12;
    s.direction = (s.direction + deltaDir + 360) % 360;
    dirStr = Math.round(s.direction).toString().padStart(3, '0');

    // 気温のゆるやかな変動: 18.0〜28.0℃
    const deltaTemp = (Math.random() - 0.5) * 0.1;
    s.temperature = Math.max(10.0, Math.min(35.0, s.temperature + deltaTemp));
    const sign = s.temperature >= 0 ? '+' : '-';
    tempStr = sign + Math.abs(s.temperature).toFixed(1).padStart(4, '0');

    const line = `${speedStr}[m/s],${dirStr},${tempStr}`;
    this._handleRawLine(line);
  }

  /**
   * 状態変化を通知
   * @private
   */
  _updateStatus(status) {
    if (this.onStatusChange) {
      this.onStatusChange(status, {
        isConnected: this.isConnected,
        isReconnecting: this.isReconnecting,
        isDemoMode: this.isDemoMode
      });
    }
  }
}
