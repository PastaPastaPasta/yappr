import { logger } from '@/lib/logger';
import { getEvoSdk } from './evo-sdk-service';
import { identityService } from './identity-service';
import { signerService } from './signer-service';
import { matchIdentityKey } from '@/lib/crypto/keys';
import { KeyPurpose } from '@/lib/crypto/identity-keys';
import type { IdentityPublicKey as WasmIdentityPublicKey } from '@dashevo/wasm-sdk/compressed';
import { CREDITS_PER_DASH, keyNetwork } from '@/lib/constants'
import { extractErrorMessage, sentWriteOutcomeUnknown } from '@/lib/error-utils'

export interface TipResult {
  success: boolean;
  error?: string;
  errorCode?:
    | 'INSUFFICIENT_BALANCE'
    | 'SELF_TIP'
    | 'NETWORK_ERROR'
    | 'INVALID_AMOUNT'
    | 'INVALID_KEY'
    /**
     * The transfer was broadcast and no verdict came back (a timeout, or a
     * result proof that could not be checked during a quorum rotation). The
     * tip may still land — the UI must never offer a blind retry, or the user
     * sends their money twice.
     */
    | 'UNCONFIRMED';
}

/**
 * A credit tip that was sent but not confirmed. A credit transfer leaves no
 * record on chain that names it, so nothing here can prove it landed: the
 * user checks their balance.
 */
const CREDIT_TIP_UNCONFIRMED = "Your tip was sent but we couldn't confirm it landed. Check your balance before sending another — it may still be settling."

// Conversion: 1 DASH = 100,000,000,000 credits on Dash Platform
// (Platform credits are different from core duffs)
export { CREDITS_PER_DASH };
export const MIN_TIP_CREDITS = 100_000_000; // 0.001 DASH minimum

class TipService {
  /**
   * The enabled transfer key the private key corresponds to, so signer and key
   * can never disagree. `specificKeyId` pins the match to one key.
   */
  private findMatchingTransferKey(
    privateKeyWif: string,
    wasmPublicKeys: WasmIdentityPublicKey[],
    specificKeyId?: number
  ): WasmIdentityPublicKey | null {
    const result = matchIdentityKey(privateKeyWif, wasmPublicKeys, {
      network: keyNetwork(),
      purpose: KeyPurpose.TRANSFER,
      keyId: specificKeyId,
    });
    if (!result.ok) {
      if (result.reason === 'wrong-key-id') {
        logger.error(`Requested key ID ${specificKeyId} but private key matches key ID ${result.match.keyId}`);
      } else {
        logger.error('Transfer private key does not match any transfer key on this identity');
      }
      return null;
    }
    logger.debug(`Matched transfer key: id=${result.match.keyId}`);
    return result.key;
  }

  /**
   * Send a DASH **credit** tip to another identity.
   *
   * A credit transfer leaves no readable document behind — the SDK returns no
   * transition id and nothing on chain says who was tipped for what — so this
   * path is unprovable by construction and is kept only as the plain
   * "send someone DASH" option. Nothing is announced on the user's behalf.
   *
   * @param senderId - The sender's identity ID
   * @param recipientId - The recipient's identity ID
   * @param amountCredits - Amount in credits
   * @param transferKeyWif - The sender's transfer private key in WIF format
   * @param keyId - Optional key ID to use (if identity has multiple transfer keys)
   */
  async sendTip(
    senderId: string,
    recipientId: string,
    amountCredits: number,
    transferKeyWif: string,
    keyId?: number
  ): Promise<TipResult> {
    // Validation: prevent self-tipping
    if (senderId === recipientId) {
      return { success: false, error: 'Cannot tip yourself', errorCode: 'SELF_TIP' };
    }

    if (!Number.isSafeInteger(amountCredits)) {
      return { success: false, error: 'Enter a smaller amount', errorCode: 'INVALID_AMOUNT' };
    }

    // Validation: minimum amount
    if (amountCredits < MIN_TIP_CREDITS) {
      return {
        success: false,
        error: `Minimum tip is ${this.formatDash(this.creditsToDash(MIN_TIP_CREDITS))}`,
        errorCode: 'INVALID_AMOUNT'
      };
    }

    // Validation: transfer key provided
    if (!transferKeyWif || transferKeyWif.trim().length === 0) {
      return { success: false, error: 'Transfer key is required', errorCode: 'INVALID_KEY' };
    }

    // Set once the transfer is handed to the SDK: an error before that sent nothing.
    let sent = false;
    let confirmedBalance: number | null = null;
    try {
      // Check sender balance. If the balance fetch itself fails, don't treat
      // that as "0 credits" — skip the pre-check and let the transfer be the
      // authority (the chain rejects underfunded transfers anyway).
      try {
        identityService.clearCache(senderId);
        confirmedBalance = (await identityService.getBalance(senderId)).confirmed;
      } catch (error) {
        logger.warn('Could not fetch balance before tip; proceeding without pre-check:', error);
      }
      if (confirmedBalance !== null && confirmedBalance < amountCredits) {
        return {
          success: false,
          error: `Insufficient balance. You have ${this.formatDash(this.creditsToDash(confirmedBalance))}.`,
          errorCode: 'INSUFFICIENT_BALANCE'
        };
      }

      const sdk = await getEvoSdk();

      // Fetch sender identity WASM object
      const identity = await sdk.identities.fetch(senderId);
      if (!identity) {
        return {
          success: false,
          error: 'Sender identity not found',
          errorCode: 'NETWORK_ERROR'
        };
      }

      // Get WASM public keys and find the transfer key that matches the private key
      const wasmPublicKeys = identity.publicKeys;
      const transferKey = this.findMatchingTransferKey(transferKeyWif.trim(), wasmPublicKeys, keyId);
      if (!transferKey) {
        return {
          success: false,
          error: 'No matching transfer key found. The provided private key does not match any transfer key on this identity.',
          errorCode: 'INVALID_KEY'
        };
      }

      // Log transfer details
      logger.debug('Transfer args:', JSON.stringify({
        senderId,
        recipientId,
        amount: amountCredits.toString(),
        keyId: transferKey.keyId
      }, null, 2));

      // Create signer with the transfer key
      const { signer, identityKey: signingKey } = await signerService.createSignerFromWasmKey(
        transferKeyWif.trim(),
        transferKey
      );

      logger.debug('Calling sdk.identities.creditTransfer...');
      // Cast needed: SDK has duplicate IdentityCreditTransferOptions interfaces that get merged.
      // The high-level facade only needs { identity, recipientId, amount, signer, signingKey? }.
      sent = true;
      const result = await sdk.identities.creditTransfer({
        identity,
        recipientId,
        amount: BigInt(amountCredits),
        signer,
        signingKey
      } as Parameters<typeof sdk.identities.creditTransfer>[0]);

      // Clear sender's balance cache so it refreshes
      identityService.clearCache(senderId);

      logger.debug('Tip transfer result:', result);

      return {
        success: true,
      };

    } catch (error) {
      logger.error('Tip transfer error:', error);
      const errorMessage = extractErrorMessage(error);

      // Sent, and no verdict came back: a DAPI 504 or timeout on the wait, a
      // result proof that could not be checked (a quorum rotation), a transport
      // failure. It may well have landed, and nothing here may invite a second
      // send (or call it a key problem: "quorum key unavailable" mentions a
      // key). Balances cannot tell this transfer from any other, so it is never
      // confirmed from them: the user checks.
      if (sent && sentWriteOutcomeUnknown(error)) {
        identityService.clearCache(senderId);
        return { success: false, error: CREDIT_TIP_UNCONFIRMED, errorCode: 'UNCONFIRMED' };
      }

      // Check for invalid key errors - match various SDK error patterns
      const lowerError = errorMessage.toLowerCase();
      if (
        lowerError.includes('private') ||
        lowerError.includes('key') ||
        lowerError.includes('signature') ||
        lowerError.includes('wif') ||
        lowerError.includes('invalid') ||
        lowerError.includes('mismatch') ||
        lowerError.includes('security') ||
        lowerError.includes('authentication') ||
        lowerError.includes('verify')
      ) {
        return {
          success: false,
          error: 'Invalid transfer key. The key you provided does not match this identity.',
          errorCode: 'INVALID_KEY'
        };
      }

      return {
        success: false,
        error: `Transfer failed: ${errorMessage}`,
        errorCode: 'NETWORK_ERROR'
      };
    }
  }

  /**
   * Convert Dash amount to credits
   */
  dashToCredits(dashAmount: number): number {
    return Math.floor(dashAmount * CREDITS_PER_DASH);
  }

  /**
   * Convert credits to Dash
   */
  creditsToDash(credits: number): number {
    return credits / CREDITS_PER_DASH;
  }

  /**
   * Format Dash amount for display
   */
  formatDash(dash: number): string {
    if (dash < 0.0001) {
      return `${(dash * CREDITS_PER_DASH).toFixed(0)} credits`;
    }
    return `${dash.toFixed(4)} DASH`;
  }

}

export const tipService = new TipService();
