import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import {
  connectWifi,
  forgetWifi,
  getWifiStatus,
  listWifiNetworks,
  WifiError,
  WifiNetwork,
  WifiStatus,
} from '../api/wifi';
import { bevel, blockFont, colors, spacing } from '../theme';
import { Checkbox } from './Checkbox';

interface Props {
  visible: boolean;
  wifiUrl: string;
  onClose: () => void;
}

// What the person is doing right now: browsing, typing a password for a
// network, typing a hidden network's name, or waiting on a join.
type Step =
  | { name: 'list' }
  | { name: 'password'; ssid: string; hidden: boolean; retry: boolean }
  | { name: 'hidden' }
  | { name: 'connecting'; ssid: string };

const BARS = ['▂', '▄', '▆', '█'];

function barCount(signal: number): number {
  return signal >= 75 ? 4 : signal >= 50 ? 3 : signal >= 25 ? 2 : 1;
}

function SignalBars({ signal }: { signal: number }) {
  const n = barCount(signal);
  return (
    <Text accessibilityLabel={`Signal ${n} of 4`} style={styles.bars}>
      {BARS.map((b, i) => (
        <Text key={i} style={i < n ? styles.barOn : styles.barOff}>
          {b}
        </Text>
      ))}
    </Text>
  );
}

export function WifiModal({ visible, wifiUrl, onClose }: Props) {
  const [status, setStatus] = useState<WifiStatus | null>(null);
  const [networks, setNetworks] = useState<WifiNetwork[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [step, setStep] = useState<Step>({ name: 'list' });
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [hiddenName, setHiddenName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Bumped on close/reopen so a slow reply for an old screen is ignored.
  const generation = useRef(0);

  const refresh = useCallback(
    async (rescan: boolean) => {
      const gen = generation.current;
      setScanning(true);
      setError(null);
      try {
        const [s, n] = await Promise.all([getWifiStatus(wifiUrl), listWifiNetworks(wifiUrl, rescan)]);
        if (gen !== generation.current) return;
        setStatus(s);
        setNetworks(n);
      } catch (err) {
        if (gen !== generation.current) return;
        setError(err instanceof WifiError ? err.message : 'Something went wrong with Wi-Fi settings.');
        setStatus(null);
        setNetworks(null);
      } finally {
        if (gen === generation.current) setScanning(false);
      }
    },
    [wifiUrl]
  );

  useEffect(() => {
    if (!visible) return;
    generation.current += 1;
    setStep({ name: 'list' });
    setPassword('');
    setShowPassword(false);
    setHiddenName('');
    setError(null);
    setNotice(null);
    setStatus(null);
    setNetworks(null);
    refresh(true);
    return () => {
      generation.current += 1;
    };
  }, [visible, refresh]);

  const canChange = status?.canChange === true;

  const join = async (ssid: string, opts: { password?: string; hidden?: boolean } = {}) => {
    const gen = generation.current;
    setStep({ name: 'connecting', ssid });
    setError(null);
    setNotice(null);
    try {
      const next = await connectWifi(wifiUrl, { ssid, password: opts.password || undefined, hidden: opts.hidden });
      if (gen !== generation.current) return;
      setPassword('');
      setStatus(next);
      setStep({ name: 'list' });
      setNotice(`Connected to ${next.ssid ?? ssid}.`);
      refresh(false);
    } catch (err) {
      if (gen !== generation.current) return;
      const e = err instanceof WifiError ? err : new WifiError('Something went wrong with Wi-Fi settings.', 'unknown');
      const stayed = e.stayedOn ? ` You're still connected to ${e.stayedOn}.` : '';
      const needsPassword = e.code === 'wrong_password' || e.code === 'password_required' || e.code === 'bad_password_length';
      if (needsPassword) {
        // Straight back to the password box so it can be fixed.
        setPassword('');
        setStep({ name: 'password', ssid, hidden: !!opts.hidden, retry: true });
      } else {
        setStep({ name: 'list' });
      }
      setError(e.message + (needsPassword ? '' : stayed));
      if (!needsPassword) refresh(false);
    }
  };

  const pick = (net: WifiNetwork) => {
    if (!canChange || net.active || step.name === 'connecting') return;
    setError(null);
    setNotice(null);
    if (net.kind === 'enterprise') {
      setError("That's a work or school network that needs a username too. I can only join networks that need just a password.");
    } else if (net.kind === 'password' && !net.saved) {
      setPassword('');
      setShowPassword(false);
      setStep({ name: 'password', ssid: net.ssid, hidden: false, retry: false });
    } else {
      join(net.ssid);
    }
  };

  const forget = async (ssid: string) => {
    setError(null);
    setNotice(null);
    try {
      await forgetWifi(wifiUrl, ssid);
      setNotice(`Forgot ${ssid}.`);
    } catch (err) {
      setError(err instanceof WifiError ? err.message : 'Something went wrong with Wi-Fi settings.');
    }
    refresh(false);
  };

  const connecting = step.name === 'connecting';
  const passwordShort = password.length > 0 && password.length < 8;

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={styles.container}>
        <Text style={styles.title}>Wi-Fi</Text>

        <View style={styles.statusBox}>
          <Text style={styles.statusLabel}>Connected to</Text>
          {status?.connected && status.ssid ? (
            <>
              <View style={styles.row}>
                <Text style={styles.statusValue} numberOfLines={1}>
                  {status.ssid}
                </Text>
                {status.signal !== null && <SignalBars signal={status.signal} />}
              </View>
              {status.address && <Text style={styles.note}>Address {status.address}</Text>}
            </>
          ) : (
            <Text style={styles.statusValue}>
              {!status ? (scanning ? 'checking…' : '—') : status.connecting ? 'connecting…' : 'no network'}
            </Text>
          )}
          {status?.radio === 'disabled' && (
            <Text style={styles.errorText}>Wi-Fi is switched off on this Pi, so there is nothing to join.</Text>
          )}
        </View>

        {status && !canChange && (
          <Text style={styles.note}>
            To change Wi-Fi, use the Dolly Pocket's own screen. For safety, a phone or computer can only look.
          </Text>
        )}
        {notice && <Text style={styles.success}>{notice}</Text>}
        {error && <Text style={styles.errorText}>{error}</Text>}

        {connecting && (
          <View style={styles.centerBox}>
            <ActivityIndicator color={colors.textPrimary} />
            <Text style={styles.note}>
              Connecting to {step.ssid}… this can take up to half a minute. Please don't unplug anything.
            </Text>
          </View>
        )}

        {step.name === 'password' && (
          <View style={styles.formBox}>
            <Text style={styles.label} numberOfLines={1}>
              Password for {step.ssid}
            </Text>
            <TextInput
              style={styles.input}
              value={password}
              onChangeText={setPassword}
              secureTextEntry={!showPassword}
              autoFocus
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              spellCheck={false}
              placeholder="Wi-Fi password"
              placeholderTextColor={colors.placeholder}
              onSubmitEditing={() => password && join(step.ssid, { password, hidden: step.hidden })}
              returnKeyType="go"
            />
            {passwordShort && <Text style={styles.note}>A Wi-Fi password is at least 8 characters.</Text>}
            <View style={styles.switchRow}>
              <Text style={styles.note}>Show password</Text>
              <Checkbox value={showPassword} onValueChange={setShowPassword} />
            </View>
            <View style={styles.actions}>
              <Pressable
                style={[styles.actionButton, styles.cancelButton]}
                onPress={() => {
                  setPassword('');
                  setError(null);
                  setStep({ name: 'list' });
                }}
              >
                <Text style={styles.actionButtonText}>Back</Text>
              </Pressable>
              <Pressable
                style={[styles.actionButton, styles.primaryButton, !password && styles.disabled]}
                disabled={!password}
                onPress={() => join(step.ssid, { password, hidden: step.hidden })}
              >
                <Text style={styles.actionButtonText}>Join</Text>
              </Pressable>
            </View>
          </View>
        )}

        {step.name === 'hidden' && (
          <View style={styles.formBox}>
            <Text style={styles.label}>Network name</Text>
            <TextInput
              style={styles.input}
              value={hiddenName}
              onChangeText={setHiddenName}
              autoFocus
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              placeholder="Exactly as it's spelled"
              placeholderTextColor={colors.placeholder}
              returnKeyType="next"
            />
            <View style={styles.actions}>
              <Pressable style={[styles.actionButton, styles.cancelButton]} onPress={() => setStep({ name: 'list' })}>
                <Text style={styles.actionButtonText}>Back</Text>
              </Pressable>
              <Pressable
                style={[styles.actionButton, styles.primaryButton, !hiddenName.trim() && styles.disabled]}
                disabled={!hiddenName.trim()}
                onPress={() => {
                  setPassword('');
                  setShowPassword(false);
                  setStep({ name: 'password', ssid: hiddenName, hidden: true, retry: false });
                }}
              >
                <Text style={styles.actionButtonText}>Next</Text>
              </Pressable>
            </View>
          </View>
        )}

        {step.name === 'list' && (
          <ScrollView style={styles.list} keyboardShouldPersistTaps="handled" indicatorStyle="black">
            {!networks && scanning && (
              <View style={styles.centerBox}>
                <ActivityIndicator color={colors.textPrimary} />
                <Text style={styles.note}>Looking for networks…</Text>
              </View>
            )}
            {networks?.length === 0 && (
              <Text style={styles.note}>I don't see any networks nearby. Press Scan to look again.</Text>
            )}
            {networks?.map((net) => (
              <Pressable
                key={net.ssid}
                style={[styles.netRow, net.active && styles.netRowActive]}
                onPress={() => pick(net)}
                disabled={!canChange || net.active}
                accessibilityRole="button"
                accessibilityLabel={`${net.ssid}${net.kind !== 'open' ? ', needs a password' : ''}${net.active ? ', connected' : ''}`}
              >
                <View style={styles.netMain}>
                  <Text style={styles.netName} numberOfLines={1}>
                    {net.active ? '✓ ' : ''}
                    {net.ssid}
                  </Text>
                  <Text style={styles.netMeta}>
                    {net.kind === 'open' ? 'Open' : net.kind === 'enterprise' ? 'Work/school login' : 'Password'}
                    {net.saved ? ' · Saved' : ''}
                  </Text>
                </View>
                {net.saved && !net.active && canChange && (
                  <Pressable style={styles.smallButton} onPress={() => forget(net.ssid)} hitSlop={6}>
                    <Text style={styles.smallButtonText}>Forget</Text>
                  </Pressable>
                )}
                <SignalBars signal={net.signal} />
              </Pressable>
            ))}
            {canChange && networks && (
              <Pressable style={styles.netRow} onPress={() => setStep({ name: 'hidden' })}>
                <Text style={styles.netName}>Other (hidden) network…</Text>
              </Pressable>
            )}
          </ScrollView>
        )}

        <View style={styles.actions}>
          <Pressable
            style={[styles.actionButton, styles.cancelButton, (scanning || connecting) && styles.disabled]}
            onPress={() => refresh(true)}
            disabled={scanning || connecting}
          >
            {scanning ? <ActivityIndicator color={colors.textPrimary} /> : <Text style={styles.actionButtonText}>Scan</Text>}
          </Pressable>
          <Pressable
            style={[styles.actionButton, styles.primaryButton, connecting && styles.disabled]}
            onPress={onClose}
            disabled={connecting}
          >
            <Text style={styles.actionButtonText}>Close</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg, padding: spacing.xl, paddingTop: 24 },
  title: { fontSize: 22, fontWeight: '700', fontFamily: blockFont, marginBottom: 16, color: colors.textPrimary },
  statusBox: {
    backgroundColor: colors.inputBg,
    borderWidth: bevel.width,
    ...bevel.sunken,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  statusLabel: { fontFamily: blockFont, fontSize: 12, textTransform: 'uppercase', color: colors.textSecondary },
  statusValue: { flex: 1, fontFamily: blockFont, fontSize: 18, fontWeight: '700', color: colors.textPrimary },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  label: {
    fontSize: 13,
    fontFamily: blockFont,
    color: colors.textSecondary,
    marginBottom: 6,
    textTransform: 'uppercase',
  },
  note: { fontFamily: blockFont, fontSize: 13, color: colors.textSecondary, marginTop: 4 },
  success: { color: colors.success, fontFamily: blockFont, marginTop: 4, marginBottom: 4 },
  errorText: { color: colors.error, fontFamily: blockFont, marginTop: 4, marginBottom: 4 },
  centerBox: { alignItems: 'center', paddingVertical: spacing.xl, gap: spacing.sm },
  formBox: { flex: 1, marginTop: spacing.sm },
  input: {
    backgroundColor: colors.inputBg,
    borderWidth: bevel.width,
    ...bevel.sunken,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 18,
    lineHeight: 22,
    fontFamily: blockFont,
    color: colors.textPrimary,
  },
  switchRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: spacing.md },
  list: { flex: 1, marginTop: spacing.sm },
  netRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.panelBg,
    borderWidth: bevel.width,
    ...bevel.raised,
    paddingHorizontal: 12,
    paddingVertical: 12,
    marginBottom: spacing.sm,
    minHeight: 56,
  },
  netRowActive: { backgroundColor: colors.accent },
  netMain: { flex: 1 },
  netName: { fontFamily: blockFont, fontSize: 16, fontWeight: '700', color: colors.textPrimary },
  netMeta: { fontFamily: blockFont, fontSize: 12, color: colors.textSecondary },
  bars: { fontFamily: blockFont, fontSize: 16, letterSpacing: 1 },
  barOn: { color: colors.textPrimary },
  barOff: { color: 'rgba(46,15,61,0.25)' },
  smallButton: {
    backgroundColor: colors.panelBg,
    borderWidth: bevel.width,
    ...bevel.raised,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  smallButtonText: { fontFamily: blockFont, fontSize: 12, fontWeight: '700', color: colors.textPrimary },
  actions: { flexDirection: 'row', paddingTop: 12, gap: 12 },
  actionButton: {
    flex: 1,
    borderWidth: bevel.width,
    ...bevel.raised,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelButton: { backgroundColor: colors.panelBg },
  primaryButton: { backgroundColor: colors.accent },
  disabled: { opacity: 0.5 },
  actionButtonText: { fontSize: 16, fontWeight: '700', fontFamily: blockFont, color: colors.textPrimary },
});
