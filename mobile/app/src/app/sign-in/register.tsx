import type { KeyToRegister } from '@engine/api';
import { router, Stack } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { ChatBubbleLeftRightIcon, LockClosedIcon } from 'react-native-heroicons/outline';

import { copy } from '~/features/auth/copy';
import {
  cancelKeyExchange,
  checkRegistrationNow,
  continueRegistration,
  retry,
  useKeyExchange,
} from '~/features/auth/key-exchange';
import {
  DevWalletUri,
  KeepAwake,
  StatusBlock,
  useCancelOnBack,
  useForegroundRepoll,
  useSignedInHandoff,
  WaitingLine,
  WalletRequest,
} from '~/features/auth/KeyExchangeParts';
import { useCloseSignIn } from '~/features/auth/navigation';
import { HeaderClose, SignInBody } from '~/features/auth/SignInChrome';
import { cn } from '~/lib-allowlist';
import { Button } from '~/ui/Button';
import { Text } from '~/ui/Text';
import { tw, useColors } from '~/ui/tokens';

/** One row per key purpose (UX_SPEC §4.5). */
function KeyList({ keys }: { keys: KeyToRegister[] }) {
  const c = useColors();
  return (
    <View className={cn('gap-3 rounded-xl p-4', tw.bgMuted)}>
      <Text variant="subheadStrong">{copy.keyreg.list}</Text>
      {keys.map((key) => {
        const auth = key.purpose === 'authentication';
        const Icon = auth ? ChatBubbleLeftRightIcon : LockClosedIcon;
        return (
          <View key={key.keyId} className="flex-row items-center gap-3">
            <Icon size={20} color={c.accent} />
            <Text variant="body" className="flex-1">
              {auth ? copy.keyreg.authKey : copy.keyreg.encryptionKey}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

/** UX_SPEC §4.5: the first-login `dash-st:` key registration (AUTH-06). */
export default function RegisterKeysScreen() {
  const phase = useKeyExchange((s) => s.phase);
  const mode = useKeyExchange((s) => s.mode);
  const walletOpenFailed = useKeyExchange((s) => s.walletOpenFailed);
  const close = useCloseSignIn();
  useForegroundRepoll();
  useSignedInHandoff();
  useCancelOnBack();

  const cancel = () => {
    cancelKeyExchange();
    close();
  };

  const registration = phase.name === 'registering' ? phase : null;
  const qr = mode === 'qr';
  // On this device nothing is signed until "Continue in wallet": only then can the check be slow.
  const [opened, setOpened] = useState(false);
  const slow = (registration?.slow ?? false) && (qr || opened);

  let content;
  let footer;
  if (phase.name === 'signed-in') {
    content = <StatusBlock tone="done" title={copy.signin.signedIn} testID="kx-signed-in" />;
  } else if (phase.name === 'error') {
    content = <StatusBlock tone="error" title={phase.title} body={phase.message} testID="kx-error" />;
    // Only a registration check is retried here; a new request (or a poll) shows on the wallet or QR screen.
    const restarts = phase.retry !== 'registration';
    footer = (
      <Button
        label={copy.signin.tryAgain}
        size="block"
        testID="kx-try-again"
        onPress={() => {
          retry().catch(() => undefined);
          if (restarts) router.replace(qr ? '/sign-in/qr' : '/sign-in/wallet');
        }}
      />
    );
  } else if (registration) {
    content = (
      <>
        <View className="gap-2">
          <Text variant="titleLarge" tone="emphasis" accessibilityRole="header">
            {copy.keyreg.title}
          </Text>
          <Text variant="body" tone="secondary">
            {copy.keyreg.body}
          </Text>
        </View>
        <KeyList keys={registration.keys} />
        <Text variant="subhead" tone="secondary" className="text-center">
          {copy.keyreg.qrHint}
        </Text>
        {walletOpenFailed ? (
          <View className={cn('rounded-xl p-4', tw.bgMuted)} testID="kx-nothing-opened">
            <Text variant="subhead" tone="secondary">
              {copy.signin.nothingOpened}
            </Text>
          </View>
        ) : null}
        <WalletRequest
          uri={registration.uri}
          onOpen={() => {
            setOpened(true);
            continueRegistration();
          }}
          openLabel={copy.keyreg.continue}
          openTestID="kx-continue-in-wallet"
          testID="kx-register-qr"
        />
        <WaitingLine label={slow ? copy.keyreg.still : copy.signin.qrWaiting} />
      </>
    );
    if (slow) {
      footer = (
        <Button
          label={copy.keyreg.checkNow}
          variant="outline"
          size="block"
          testID="kx-check-now"
          onPress={() => {
            checkRegistrationNow().catch(() => undefined);
          }}
        />
      );
    }
  } else {
    content = <StatusBlock tone="busy" title={copy.signin.signingIn} />;
  }

  return (
    <>
      <Stack.Screen
        options={{
          title: '',
          headerShadowVisible: false,
          headerBackVisible: false,
          gestureEnabled: false,
          headerLeft: () => <HeaderClose onPress={cancel} />,
        }}
      />
      {registration ? <KeepAwake /> : null}
      <SignInBody footer={footer} testID="sign-in-register">
        {content}
        <DevWalletUri uri={registration?.uri ?? null} />
      </SignInBody>
    </>
  );
}
