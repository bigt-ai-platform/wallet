import * as React from "react";
import { useCallback, useState } from "react";
import {
  Alert,
  TextInput,
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  Platform,
  ActivityIndicator,
} from "react-native";
import * as FileSystem from "expo-file-system/legacy";
import * as DocumentPicker from "expo-document-picker";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";

import { useWallet } from "@/state/wallet";
import PasswordInput from "@/components/PasswordInput";
import { passwordStrength, validatePasswordChange } from "@/lib/passwordPolicy";
import { allKeys as allWalletKeys, needsEthereumKey, needsPostQuantumKey, withKey } from "@/lib/walletKeys";
import { addressFromPrivateKey } from "@/lib/eth/address";
import { saveWalletFileToDevice } from "@/services/walletFile";
import {
  createEcWallet,
  createPqWallet,
  createWallet,
  importEcPrivateKey,
  importPrivateKey,
  importOldWalletFile,
  isPlainWalletJson,
  loadWallet,
  parseOldWalletFile,
  saveKeyToFile,
  serializeWalletFile,
  base64ToBytes,
  type WalletFile,
} from "./WalletHelper";

type CreateWalletStep =
  | "idle"
  | "created"
  | "enterPassword"
  | "saving"
  | "done";
type ImportKeyStep = "idle" | "enterKey" | "enterPassword" | "saving" | "done";
type LoadFileStep = "idle" | "enterPassword" | "loading" | "done";
type OldWalletStep =
  | "idle"
  | "enterOldPassword"
  | "enterNewPassword"
  | "saving"
  | "done";

const isWeb = Platform.OS === "web";

export default function KeysScreen() {
  const { t } = useTranslation();
  const {
    publicInfo,
    isUnlocked,
    storeEncryptedWallet,
    lockWallet,
    unlockWallet,
    getUnlockedWallet,
    getPassword,
  } = useWallet();
  const [addingKey, setAddingKey] = useState<null | "ethereum" | "bigt-ai">(null);
  const unlockedFile = getUnlockedWallet();
  const walletKeyList = unlockedFile ? allWalletKeys(unlockedFile) : [];

  const hasExistingWallet = !!publicInfo?.hasEncryptedWallet;

  // State for wallet creation flow
  const [step, setStep] = useState<CreateWalletStep>("idle");
  const [newWallet, setNewWallet] = useState<WalletFile | null>(null);
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [walletAddress, setWalletAddress] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  // State for loading existing wallet
  const [loadMode, setLoadMode] = useState(false);
  const [loadPassword, setLoadPassword] = useState("");
  const [loadedWallet, setLoadedWallet] = useState<WalletFile | null>(null);

  // State for unlocking existing wallet
  const [unlockPassword, setUnlockPassword] = useState("");
  const [isUnlocking, setIsUnlocking] = useState(false);

  // State for changing the encryption password of the unlocked wallet
  const [changePwdOpen, setChangePwdOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [changePwdError, setChangePwdError] = useState("");
  const [isChangingPwd, setIsChangingPwd] = useState(false);

  // State for import private key flow
  const [importStep, setImportStep] = useState<ImportKeyStep>("idle");
  const [importKind, setImportKind] = useState<"PQ" | "EC">("PQ");
  const [privateKeyInput, setPrivateKeyInput] = useState("");
  const [importedWallet, setImportedWallet] = useState<WalletFile | null>(null);

  // State for load from file flow
  const [loadFileStep, setLoadFileStep] = useState<LoadFileStep>("idle");
  const [loadFilePassword, setLoadFilePassword] = useState("");
  const [loadedFileContent, setLoadedFileContent] = useState<string>("");

  // State for importing an old-format .wallet file (legacy protobuf)
  const [oldWalletStep, setOldWalletStep] = useState<OldWalletStep>("idle");
  const [oldWalletBytes, setOldWalletBytes] = useState<Uint8Array | null>(null);
  const [oldWalletPassword, setOldWalletPassword] = useState("");
  // The saved wallet has no password (plain JSON) — the done state must not
  // claim it was encrypted.
  const [savedPlain, setSavedPlain] = useState(false);

  const newPwdStrength = passwordStrength(newPassword);

  // Create a new wallet
  const handleCreateWallet = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage("");

    try {
      const wallet = await createWallet();
      setNewWallet(wallet);
      setWalletAddress(wallet.wallet.address);
      setStep("created");
    } catch (error) {
      console.error("Error creating wallet:", error);
      const msg = (error as Error).message;
      setErrorMessage(t("keys.errCreate", { message: msg }));
      Alert.alert(t("keys.errorHead"), t("keys.errCreate", { message: msg }));
    } finally {
      setIsLoading(false);
    }
  }, [t]);

  // Create a legacy EC wallet (Ethereum / TRON compatible).
  const handleAddKey = useCallback(
    async (role: "ethereum" | "bigt-ai") => {
      const file = getUnlockedWallet();
      if (!file || addingKey) return;
      setAddingKey(role);
      setErrorMessage("");
      try {
        const extra =
          role === "ethereum"
            ? { ...createEcWallet().wallet, role: "ethereum" as const }
            : { ...createPqWallet().wallet, role: "bigt-ai" as const };
        const next = withKey(file, extra);
        const pwd = getPassword();
        const content = pwd ? await saveKeyToFile(next, pwd) : serializeWalletFile(next);
        await storeEncryptedWallet(content, next.wallet.address, pwd ?? undefined);
        Alert.alert(
          t("keys.keyAddedTitle"),
          t(role === "ethereum" ? "keys.ethKeyAdded" : "keys.pqKeyAdded"),
        );
      } catch (error) {
        Alert.alert(t("keys.errorHead"), (error as Error).message);
      } finally {
        setAddingKey(null);
      }
    },
    [addingKey, getPassword, getUnlockedWallet, storeEncryptedWallet, t],
  );

  /**
   * Export the CURRENT wallet (every key: PQ + EC, plus any added later) as a
   * file. Required after "Add key": the address changes and the only backup on
   * the phone is the app storage — a new phone needs this file.
   */
  const handleExportWallet = useCallback(async () => {
    const file = getUnlockedWallet();
    if (!file) {
      Alert.alert(t('keys.exportTitle'), t('keys.exportLocked'));
      return;
    }
    setIsLoading(true);
    try {
      const pwd = getPassword();
      const content = pwd ? await saveKeyToFile(file, pwd) : serializeWalletFile(file);
      const fileName = `wallet_${file.wallet.address.slice(0, 8)}_${Date.now()}.json`;
      const saved = await saveWalletFileToDevice(content, fileName);
      Alert.alert(t('keys.exportTitle'), t('keys.exportedAs', { file: saved.location ?? saved.fileName }));
    } catch (error) {
      if ((error as { name?: string })?.name === 'AbortError') return;
      Alert.alert(t('keys.errorHead'), t('keys.exportFailed', { message: (error as Error).message }));
    } finally {
      setIsLoading(false);
    }
  }, [getPassword, getUnlockedWallet, t]);

  // Proceed to password entry
  const handleProceedToPassword = useCallback(() => {
    setStep("enterPassword");
  }, []);

  // Save wallet with password
  const handleSaveWallet = useCallback(async () => {
    if (!newWallet) {
      setErrorMessage(t("keys.errNoWallet"));
      return;
    }

    if (!password) {
      setErrorMessage(t("keys.errEnterPassword"));
      return;
    }

    if (password !== confirmPassword) {
      setErrorMessage(t("keys.errMismatch"));
      return;
    }

    if (password.length < 6) {
      setErrorMessage(t("keys.errShortPassword"));
      return;
    }

    setIsLoading(true);
    setErrorMessage("");
    setStep("saving");

    try {
      const encryptedContent = await saveKeyToFile(newWallet, password);

      await storeEncryptedWallet(
        encryptedContent,
        newWallet.wallet.address,
        password,
      );

      const fileName = `wallet_${newWallet.wallet.address.slice(0, 8)}_${Date.now()}.json`;

      try {
        const saved = await saveWalletFileToDevice(encryptedContent, fileName);
        setStep("done");
        Alert.alert(
          t("keys.successHead"),
          saved.location
            ? t("keys.savedAs", { fileName: saved.location })
            : isWeb
              ? t("keys.createdDownloaded")
              : t("keys.savedAs", { fileName: saved.fileName }),
        );
      } catch (pickerError) {
        if ((pickerError as { name?: string })?.name === "AbortError") {
          setStep("enterPassword");
          setErrorMessage(t("keys.errSaveCancelled"));
          setIsLoading(false);
          return;
        }
        throw pickerError;
      }
    } catch (error) {
      console.error("Error saving wallet:", error);
      const msg = (error as Error).message;
      setErrorMessage(t("keys.errSave", { message: msg }));
      setStep("enterPassword");
      Alert.alert(t("keys.errorHead"), t("keys.errSave", { message: msg }));
    } finally {
      setIsLoading(false);
    }
  }, [newWallet, password, confirmPassword, storeEncryptedWallet, t]);

  // Reset to start over
  const handleReset = useCallback(() => {
    setStep("idle");
    setNewWallet(null);
    setPassword("");
    setConfirmPassword("");
    setWalletAddress("");
    setErrorMessage("");
    setLoadMode(false);
    setLoadPassword("");
    setLoadedWallet(null);
    setImportStep("idle");
    setImportKind("PQ");
    setPrivateKeyInput("");
    setImportedWallet(null);
    setLoadFileStep("idle");
    setLoadFilePassword("");
    setLoadedFileContent("");
    setOldWalletStep("idle");
    setOldWalletBytes(null);
    setOldWalletPassword("");
    setUnlockPassword("");
    setIsUnlocking(false);
    setChangePwdOpen(false);
    setCurrentPassword("");
    setNewPassword("");
    setConfirmNewPassword("");
    setChangePwdError("");
    setIsChangingPwd(false);
    setSavedPlain(false);
  }, []);

  // Unlock existing wallet
  const handleUnlockWallet = useCallback(async () => {
    if (!unlockPassword) {
      setErrorMessage(t("keys.errEnterYourPassword"));
      return;
    }

    setIsUnlocking(true);
    setErrorMessage("");

    try {
      await unlockWallet(unlockPassword);
      setUnlockPassword("");
      Alert.alert(t("keys.successHead"), t("keys.unlockSuccess"));
    } catch (error) {
      console.error("Error unlocking wallet:", error);
      setErrorMessage(t("keys.wrongPassword"));
      Alert.alert(t("keys.errorHead"), t("keys.wrongPassword"));
    } finally {
      setIsUnlocking(false);
    }
  }, [unlockPassword, unlockWallet, t]);

  /**
   * Re-encrypt the unlocked wallet with a new password.
   *
   * The current password is verified by decrypting the stored file through the
   * normal unlock path (so a wrong current password cannot overwrite it), then
   * the decrypted wallet is re-encrypted and stored with the new password. The
   * remembered device unlock is refreshed by storeEncryptedWallet.
   */
  const handleChangePassword = useCallback(async () => {
    setChangePwdError("");
    const invalid = validatePasswordChange(currentPassword, newPassword, confirmNewPassword);
    if (invalid) {
      setChangePwdError(t(invalid));
      return;
    }
    if (!getUnlockedWallet()) {
      setChangePwdError(t("wallet.unlockFirst"));
      return;
    }

    setIsChangingPwd(true);
    let unlocked: WalletFile;
    try {
      unlocked = await unlockWallet(currentPassword);
    } catch {
      setChangePwdError(t("keys.errWrongCurrentPassword"));
      setIsChangingPwd(false);
      return;
    }

    try {
      const encryptedContent = await saveKeyToFile(unlocked, newPassword);
      await storeEncryptedWallet(encryptedContent, unlocked.wallet.address, newPassword);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmNewPassword("");
      setChangePwdOpen(false);
      Alert.alert(t("keys.passwordChanged"), t("keys.passwordChangedDesc"));
    } catch (error) {
      setChangePwdError(t("keys.errSave", { message: (error as Error).message }));
    } finally {
      setIsChangingPwd(false);
    }
  }, [
    confirmNewPassword,
    currentPassword,
    getUnlockedWallet,
    newPassword,
    storeEncryptedWallet,
    t,
    unlockWallet,
  ]);

  // Start load from file flow
  const handleLoadFromFile = useCallback(async () => {
    setErrorMessage("");

    try {
      if (isWeb) {
        // Web file picker
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".json,application/json";

        input.onchange = async (e: any) => {
          const file = e.target?.files?.[0];
          if (file) {
            const reader = new FileReader();
            reader.onload = (event) => {
              const content = event.target?.result as string;
              setLoadedFileContent(content);
              // Unencrypted wallet files (plain SerializedWallet) need no
              // password — go straight to loading.
              setLoadFileStep(isPlainWalletJson(content) ? "loading" : "enterPassword");
            };
            reader.onerror = () => {
              setErrorMessage(t("keys.failReadFile"));
              Alert.alert(t("keys.errorHead"), t("keys.failReadFile"));
            };
            reader.readAsText(file);
          }
        };

        input.click();
      } else {
        // Native file picker
        const result = await DocumentPicker.getDocumentAsync({
          type: "application/json",
          copyToCacheDirectory: true,
        });

        if (result.canceled) {
          return;
        }

        const fileUri = result.assets[0].uri;
        const content = await FileSystem.readAsStringAsync(fileUri);
        setLoadedFileContent(content);
        setLoadFileStep(isPlainWalletJson(content) ? "loading" : "enterPassword");
      }
    } catch (error) {
      console.error("Error loading file:", error);
      const msg = (error as Error).message;
      setErrorMessage(t("keys.failLoadFile", { message: msg }));
      Alert.alert(t("keys.errorHead"), t("keys.failLoadFile", { message: msg }));
    }
  }, [t]);

  // Load wallet from file with password
  const handleLoadWalletFromFile = useCallback(async () => {
    if (!loadedFileContent) {
      setErrorMessage(t("keys.errNoFileLoaded"));
      return;
    }

    // Unencrypted wallet files need no password; encrypted ones do.
    const needsPassword = !isPlainWalletJson(loadedFileContent);
    if (needsPassword && !loadFilePassword) {
      setErrorMessage(t("keys.errEnterPassword"));
      return;
    }

    setIsLoading(true);
    setErrorMessage("");
    setLoadFileStep("loading");

    try {
      const wallet = await loadWallet(loadedFileContent, loadFilePassword);
      await storeEncryptedWallet(
        loadedFileContent,
        wallet.wallet.address,
        loadFilePassword,
      );

      setSavedPlain(!needsPassword);
      setWalletAddress(wallet.wallet.address);
      setLoadFileStep("done");
      Alert.alert(t("keys.successHead"), t("keys.loadSuccess"));
    } catch (error) {
      console.error("Error loading wallet:", error);
      const msg = (error as Error).message;
      setErrorMessage(t("keys.failLoadWallet", { message: msg }));
      setLoadFileStep("enterPassword");
      Alert.alert(t("keys.errorHead"), t("keys.failLoadWallet", { message: msg }));
    } finally {
      setIsLoading(false);
    }
  }, [loadedFileContent, loadFilePassword, storeEncryptedWallet, t]);

  // Start import private key flow (PQ by default, EC for Ethereum/TRON).
  const handleStartImport = useCallback((kind: "PQ" | "EC" = "PQ") => {
    setImportKind(kind);
    setPrivateKeyInput("");
    setImportStep("enterKey");
    setErrorMessage("");
  }, []);

  // Import private key
  const handleImportKey = useCallback(async () => {
    if (!privateKeyInput.trim()) {
      setErrorMessage(t("keys.errPrivateKey"));
      return;
    }

    setIsLoading(true);
    setErrorMessage("");

    try {
      const wallet = importKind === "EC" ? importEcPrivateKey(privateKeyInput) : await importPrivateKey(privateKeyInput);
      setImportedWallet(wallet);
      setWalletAddress(wallet.wallet.address);
      setImportStep("enterPassword");
    } catch (error) {
      console.error("Error importing private key:", error);
      const msg = (error as Error).message;
      setErrorMessage(t("keys.failImportKey", { message: msg }));
      Alert.alert(t("keys.errorHead"), t("keys.failImportKey", { message: msg }));
    } finally {
      setIsLoading(false);
    }
  }, [privateKeyInput, importKind, t]);

  // Save imported wallet
  const handleSaveImportedWallet = useCallback(async () => {
    if (!importedWallet) return;

    if (!password || password !== confirmPassword) {
      setErrorMessage(t("keys.errMismatch"));
      return;
    }

    if (password.length < 6) {
      setErrorMessage(t("keys.errShortPassword"));
      return;
    }

    setIsLoading(true);
    setImportStep("saving");

    try {
      const encryptedContent = await saveKeyToFile(importedWallet, password);
      await storeEncryptedWallet(
        encryptedContent,
        importedWallet.wallet.address,
        password,
      );

      setImportStep("done");
      Alert.alert(t("keys.successHead"), t("keys.importSaved"));
    } catch (error) {
      const msg = (error as Error).message;
      setErrorMessage(t("keys.errSave", { message: msg }));
      setImportStep("enterPassword");
      Alert.alert(t("keys.errorHead"), t("keys.errSave", { message: msg }));
    } finally {
      setIsLoading(false);
    }
  }, [importedWallet, password, confirmPassword, storeEncryptedWallet, t]);

  // Start import of an old-format .wallet (legacy protobuf) file
  const handleStartOldWalletImport = useCallback(async () => {
    setErrorMessage("");

    const readBytes = async (fileUriOrBuffer: any): Promise<Uint8Array> => {
      if (isWeb) return new Uint8Array(fileUriOrBuffer);
      const b64 = await FileSystem.readAsStringAsync(fileUriOrBuffer, {
        encoding: FileSystem.EncodingType.Base64,
      });
      return base64ToBytes(b64);
    };

    const processBytes = async (bytes: Uint8Array) => {
      try {
        const meta = await parseOldWalletFile(bytes);
        setOldWalletBytes(bytes);
        if (meta.encrypted) {
          setOldWalletPassword("");
          setOldWalletStep("enterOldPassword");
          return;
        }
        // Unencrypted legacy wallet: no password is needed, so import it right
        // away. It is stored as a plain wallet JSON, which the app treats as
        // already unlocked (same as a plain wallet file load).
        const walletFile = await importOldWalletFile(bytes);
        setIsLoading(true);
        try {
          await storeEncryptedWallet(
            serializeWalletFile(walletFile),
            walletFile.wallet.address,
          );
        } catch (error) {
          console.error("Error saving old wallet:", error);
          const msg = (error as Error).message;
          setErrorMessage(t("keys.errSave", { message: msg }));
          Alert.alert(t("keys.errorHead"), t("keys.errSave", { message: msg }));
          return;
        } finally {
          setIsLoading(false);
        }
        setWalletAddress(walletFile.wallet.address);
        setSavedPlain(true);
        setOldWalletStep("done");
        Alert.alert(t("keys.successHead"), t("keys.oldImported"));
      } catch (error) {
        console.error("Error parsing old wallet:", error);
        const msg = (error as Error).message;
        setErrorMessage(t("keys.notValidWallet", { message: msg }));
        Alert.alert(t("keys.errorHead"), t("keys.notValidWallet", { message: msg }));
      }
    };

    try {
      if (isWeb) {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".wallet,application/octet-stream";
        input.onchange = (e: any) => {
          const file = e.target?.files?.[0];
          if (!file) return;
          const reader = new FileReader();
          reader.onload = (event) => {
            processBytes(new Uint8Array(event.target?.result as ArrayBuffer));
          };
          reader.onerror = () => {
            setErrorMessage(t("keys.failReadFile"));
            Alert.alert(t("keys.errorHead"), t("keys.failReadFile"));
          };
          reader.readAsArrayBuffer(file);
        };
        input.click();
      } else {
        const result = await DocumentPicker.getDocumentAsync({
          copyToCacheDirectory: true,
        });
        if (result.canceled) return;
        const fileUri = result.assets[0].uri;
        processBytes(await readBytes(fileUri));
      }
    } catch (error) {
      console.error("Error loading old wallet file:", error);
      const msg = (error as Error).message;
      setErrorMessage(t("keys.failLoadFile", { message: msg }));
      Alert.alert(t("keys.errorHead"), t("keys.failLoadFile", { message: msg }));
    }
  }, [t, storeEncryptedWallet]);

  // Decrypt an encrypted old .wallet file with its original password
  const handleDecryptOldWallet = useCallback(async () => {
    if (!oldWalletBytes) {
      setErrorMessage(t("keys.errNoFileLoaded"));
      return;
    }
    if (!oldWalletPassword) {
      setErrorMessage(t("keys.errOldPassword"));
      return;
    }

    setIsLoading(true);
    setErrorMessage("");
    try {
      const walletFile = await importOldWalletFile(
        oldWalletBytes,
        oldWalletPassword,
      );
      setImportedWallet(walletFile);
      setWalletAddress(walletFile.wallet.address);
      setPassword("");
      setConfirmPassword("");
      setOldWalletStep("enterNewPassword");
    } catch (error) {
      console.error("Error decrypting old wallet:", error);
      const msg = (error as Error).message;
      setErrorMessage(t("keys.failDecrypt", { message: msg }));
      Alert.alert(t("keys.errorHead"), t("keys.failDecrypt", { message: msg }));
    } finally {
      setIsLoading(false);
    }
  }, [oldWalletBytes, oldWalletPassword, t]);

  // Save the imported old wallet with a new password
  const handleSaveOldWallet = useCallback(async () => {
    if (!importedWallet) return;

    if (!password || password !== confirmPassword) {
      setErrorMessage(t("keys.errMismatch"));
      return;
    }

    if (password.length < 6) {
      setErrorMessage(t("keys.errShortPassword"));
      return;
    }

    setIsLoading(true);
    setErrorMessage("");
    setOldWalletStep("saving");

    try {
      const encryptedContent = await saveKeyToFile(importedWallet, password);
      await storeEncryptedWallet(
        encryptedContent,
        importedWallet.wallet.address,
        password,
      );

      setOldWalletStep("done");
      Alert.alert(t("keys.successHead"), t("keys.oldImported"));
    } catch (error) {
      console.error("Error saving old wallet:", error);
      const msg = (error as Error).message;
      setErrorMessage(t("keys.errSave", { message: msg }));
      setOldWalletStep("enterNewPassword");
      Alert.alert(t("keys.errorHead"), t("keys.errSave", { message: msg }));
    } finally {
      setIsLoading(false);
    }
  }, [importedWallet, password, confirmPassword, storeEncryptedWallet, t]);

  // Store an imported old wallet WITHOUT a password (plain wallet JSON). Used
  // after decrypting an encrypted legacy file when no new password is wanted.
  const handleSaveOldWalletWithoutPassword = useCallback(async () => {
    if (!importedWallet) return;

    setIsLoading(true);
    setErrorMessage("");
    setOldWalletStep("saving");

    try {
      await storeEncryptedWallet(
        serializeWalletFile(importedWallet),
        importedWallet.wallet.address,
      );

      setSavedPlain(true);
      setOldWalletStep("done");
      Alert.alert(t("keys.successHead"), t("keys.oldImported"));
    } catch (error) {
      console.error("Error saving old wallet:", error);
      const msg = (error as Error).message;
      setErrorMessage(t("keys.errSave", { message: msg }));
      setOldWalletStep("enterNewPassword");
      Alert.alert(t("keys.errorHead"), t("keys.errSave", { message: msg }));
    } finally {
      setIsLoading(false);
    }
  }, [importedWallet, storeEncryptedWallet, t]);

  // Render functions
  const renderIdleState = () => (
    <View style={styles.container}>
      {hasExistingWallet && (
        <View style={styles.walletInfo}>
          <Text style={styles.label}>{t("keys.currentWallet")}</Text>
          <Text style={styles.address} selectable>
            {publicInfo?.address}
          </Text>
          <View style={styles.statusRow}>
            <View
              style={[styles.statusDot, isUnlocked && styles.statusDotUnlocked]}
            />
            <Text style={styles.statusText}>
              {isUnlocked ? t("keys.unlocked") : t("keys.locked")}
            </Text>
          </View>

          {!isUnlocked && (
            <>
              <View style={styles.inputGroup}>
                <Text style={styles.inputLabel}>{t("keys.password")}</Text>
                <PasswordInput
                  containerStyle={styles.input}
                  inputStyle={styles.passwordText}
                  value={unlockPassword}
                  onChangeText={setUnlockPassword}
                  placeholder={t("wallet.passwordPlaceholder")}
                  testID="keys-unlock-password"
                />
              </View>

              {errorMessage ? (
                <Text style={styles.error}>{errorMessage}</Text>
              ) : null}

              <TouchableOpacity
                style={[styles.button, styles.buttonPrimary]}
                onPress={handleUnlockWallet}
                disabled={isUnlocking}
              >
                <Text style={[styles.buttonText, styles.buttonTextPrimary]}>
                  {isUnlocking ? t("keys.unlocking") : t("keys.unlock")}
                </Text>
              </TouchableOpacity>
            </>
          )}

          {isUnlocked && (
            <>
              {walletKeyList.length > 0 ? (
                <View style={styles.keyList} testID="keys-key-list">
                  {walletKeyList.map((k) => {
                    const isEvm = k.keyType === 'EC';
                    const shown = isEvm ? addressFromPrivateKey(k.privateKey) : k.address;
                    return (
                      <View key={k.privateKey.slice(0, 12)} style={styles.keyRow}>
                        <Text style={styles.label}>
                          {isEvm ? t('keys.ethereumKey') : t('keys.bigtAiKey')}
                        </Text>
                        <Text style={styles.address} selectable>{shown}</Text>
                      </View>
                    );
                  })}
                </View>
              ) : null}
              {unlockedFile ? (
                <TouchableOpacity
                  style={[styles.button, styles.buttonPrimary]}
                  onPress={() => void handleExportWallet()}
                  disabled={isLoading}
                  testID="keys-export-wallet"
                >
                  <Text style={[styles.buttonText, styles.buttonTextPrimary]}>
                    {t('keys.exportWallet')}
                  </Text>
                </TouchableOpacity>
              ) : null}
              {unlockedFile && needsEthereumKey(unlockedFile) ? (
                <TouchableOpacity
                  style={[styles.button, styles.buttonPrimary]}
                  onPress={() => void handleAddKey('ethereum')}
                  disabled={addingKey !== null}
                  testID="keys-add-eth-key"
                >
                  <Text style={[styles.buttonText, styles.buttonTextPrimary]}>
                    {addingKey === 'ethereum' ? t('keys.adding') : t('keys.addEthKey')}
                  </Text>
                </TouchableOpacity>
              ) : null}
              {unlockedFile && needsPostQuantumKey(unlockedFile) ? (
                <TouchableOpacity
                  style={[styles.button, styles.buttonPrimary]}
                  onPress={() => void handleAddKey('bigt-ai')}
                  disabled={addingKey !== null}
                  testID="keys-add-pq-key"
                >
                  <Text style={[styles.buttonText, styles.buttonTextPrimary]}>
                    {addingKey === 'bigt-ai' ? t('keys.adding') : t('keys.addPqKey')}
                  </Text>
                </TouchableOpacity>
              ) : null}
              {getPassword() ? (
                changePwdOpen ? (
                  <View style={styles.changePwdBox} testID="keys-change-password-form">
                    <Text style={styles.inputLabel}>{t('keys.currentPassword')}</Text>
                    <PasswordInput
                      containerStyle={styles.input}
                      inputStyle={styles.passwordText}
                      value={currentPassword}
                      onChangeText={setCurrentPassword}
                      placeholder={t('wallet.passwordPlaceholder')}
                      testID="keys-current-password"
                    />
                    <Text style={[styles.inputLabel, styles.changePwdSpaced]}>{t('keys.newPassword')}</Text>
                    <PasswordInput
                      containerStyle={styles.input}
                      inputStyle={styles.passwordText}
                      value={newPassword}
                      onChangeText={setNewPassword}
                      placeholder={t('keys.enterPassword')}
                      testID="keys-new-password-change"
                    />
                    {newPassword ? (
                      <Text
                        style={[
                          styles.passwordStrength,
                          newPwdStrength === 'weak' ? styles.passwordStrengthWeak : null,
                          newPwdStrength === 'strong' ? styles.passwordStrengthStrong : null,
                        ]}
                        testID="keys-new-password-strength"
                      >
                        {t(
                          newPwdStrength === 'strong'
                            ? 'keys.passwordStrengthStrong'
                            : newPwdStrength === 'ok'
                              ? 'keys.passwordStrengthOk'
                              : 'keys.passwordStrengthWeak',
                        )}
                      </Text>
                    ) : null}
                    <Text style={[styles.inputLabel, styles.changePwdSpaced]}>{t('keys.confirmPassword')}</Text>
                    <PasswordInput
                      containerStyle={styles.input}
                      inputStyle={styles.passwordText}
                      value={confirmNewPassword}
                      onChangeText={setConfirmNewPassword}
                      placeholder={t('keys.confirmPassword2')}
                      testID="keys-confirm-new-password"
                    />
                    <Text style={styles.passwordHint}>{t('keys.passwordHint')}</Text>
                    {changePwdError ? (
                      <Text style={styles.error} testID="keys-change-password-error">{changePwdError}</Text>
                    ) : null}
                    <View style={styles.buttonRow}>
                      <TouchableOpacity
                        style={[styles.button, styles.buttonPrimary, styles.buttonFlex]}
                        onPress={() => void handleChangePassword()}
                        disabled={isChangingPwd}
                        testID="keys-change-password-save"
                      >
                        <Text style={[styles.buttonText, styles.buttonTextPrimary]}>
                          {isChangingPwd ? t('keys.saving') : t('keys.changePassword')}
                        </Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={[styles.button, styles.buttonFlex]}
                        onPress={() => {
                          setChangePwdOpen(false);
                          setCurrentPassword('');
                          setNewPassword('');
                          setConfirmNewPassword('');
                          setChangePwdError('');
                        }}
                        disabled={isChangingPwd}
                        testID="keys-change-password-cancel"
                      >
                        <Text style={[styles.buttonText, styles.buttonTextPrimary]}>{t('keys.cancel')}</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                ) : (
                  <TouchableOpacity
                    style={[styles.button]}
                    onPress={() => {
                      setChangePwdOpen(true);
                      setChangePwdError('');
                    }}
                    testID="keys-change-password"
                  >
                    <Text style={[styles.buttonText, styles.buttonTextPrimary]}>{t('keys.changePassword')}</Text>
                  </TouchableOpacity>
                )
              ) : null}
              <TouchableOpacity style={[styles.button, styles.buttonPrimary]} onPress={lockWallet}>
                <Text style={[styles.buttonText, styles.buttonTextPrimary]}>{t('keys.lock')}</Text>
              </TouchableOpacity>
            </>
          )}
        </View>
      )}

      <Text style={styles.description}>
        {t("keys.subtitle")}
      </Text>

      <TouchableOpacity
        style={[styles.button, styles.buttonPrimary]}
        onPress={handleCreateWallet}
        disabled={isLoading}
      >
        <Text style={[styles.buttonText, styles.buttonTextPrimary]}>
          {t("keys.create")}
        </Text>
      </TouchableOpacity>

      <TouchableOpacity
        style={[styles.button, styles.buttonPrimary]}
        onPress={() => handleStartImport("PQ")}
        disabled={isLoading}
      >
        <Text style={[styles.buttonText, styles.buttonTextPrimary]}>{t("keys.importKey")}</Text>
      </TouchableOpacity>

      <TouchableOpacity
        style={[styles.button, styles.buttonPrimary]}
        onPress={() => handleStartImport("EC")}
        disabled={isLoading}
        testID="keys-import-ec"
      >
        <Text style={[styles.buttonText, styles.buttonTextPrimary]}>{t("keys.importEcKey")}</Text>
      </TouchableOpacity>

      <TouchableOpacity
        style={[styles.button, styles.buttonPrimary]}
        onPress={handleLoadFromFile}
        disabled={isLoading}
      >
        <Text style={[styles.buttonText, styles.buttonTextPrimary]}>{t("keys.loadFile")}</Text>
      </TouchableOpacity>

      <TouchableOpacity
        style={[styles.button, styles.buttonPrimary]}
        onPress={handleStartOldWalletImport}
        disabled={isLoading}
      >
        <Text style={[styles.buttonText, styles.buttonTextPrimary]}>
          {t("keys.loadOldWallet")}
        </Text>
      </TouchableOpacity>
    </View>
  );

  const renderCreatedState = () => (
    <View style={styles.container}>
      <Text style={styles.title}>{t("keys.created")}</Text>

      <View style={styles.walletInfo}>
        <Text style={styles.label}>{t("keys.yourAddress")}</Text>
        <Text style={styles.address} selectable>
          {walletAddress}
        </Text>
        <Text style={styles.label}>{t("keys.yourPublicKey")}</Text>
        <Text style={styles.address} selectable>
          {newWallet?.wallet.pubkey ?? ""}
        </Text>
      </View>

      <Text style={styles.warning}>
        {t("keys.important")}
      </Text>

      <View style={styles.buttonRow}>
        <TouchableOpacity
          style={[styles.button, styles.buttonPrimary, styles.buttonFlex]}
          onPress={handleProceedToPassword}
        >
          <Text style={[styles.buttonText, styles.buttonTextPrimary]}>
            {t("keys.saveWithPassword")}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.button, styles.buttonPrimary, styles.buttonFlex]}
          onPress={handleReset}
        >
          <Text style={[styles.buttonText, styles.buttonTextPrimary]}>{t("keys.cancel")}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );

  const renderPasswordState = () => (
    <View style={styles.container}>
      <Text style={styles.title}>{t("keys.setPassword")}</Text>

      <Text style={styles.description}>
        {t("keys.passwordNote")}
      </Text>

      <View style={styles.inputGroup}>
        <Text style={styles.inputLabel}>{t("keys.password")}</Text>
        <PasswordInput
          containerStyle={styles.input}
          inputStyle={styles.passwordText}
          value={password}
          onChangeText={setPassword}
          placeholder={t("keys.enterPassword")}
          testID="keys-new-password"
        />
      </View>

      <View style={styles.inputGroup}>
        <Text style={styles.inputLabel}>{t("keys.confirmPassword")}</Text>
        <PasswordInput
          containerStyle={styles.input}
          inputStyle={styles.passwordText}
          value={confirmPassword}
          onChangeText={setConfirmPassword}
          placeholder={t("keys.confirmPassword2")}
          testID="keys-confirm-password"
        />
      </View>

      {password ? (
        <Text style={styles.passwordHint}>{t("keys.passwordHint")}</Text>
      ) : null}

      {errorMessage ? <Text style={styles.error}>{errorMessage}</Text> : null}

      <View style={styles.buttonRow}>
        <TouchableOpacity
          style={[styles.button, styles.buttonPrimary, styles.buttonFlex]}
          onPress={handleSaveWallet}
          disabled={isLoading}
        >
          <Text style={[styles.buttonText, styles.buttonTextPrimary]}>
            {isLoading ? t("keys.saving") : t("keys.saveWallet")}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.button, styles.buttonPrimary, styles.buttonFlex]}
          onPress={() => setStep("created")}
          disabled={isLoading}
        >
          <Text style={[styles.buttonText, styles.buttonTextPrimary]}>{t("keys.back")}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );

  const renderDoneState = () => (
    <View style={styles.container}>
      <Text style={[styles.title, styles.successText]}>
        {t("keys.saved")}
      </Text>

      <View style={styles.walletInfo}>
        <Text style={styles.label}>{t("keys.yourAddress")}</Text>
        <Text style={styles.address} selectable>
          {walletAddress}
        </Text>
      </View>

      <Text style={styles.description}>
        {savedPlain ? t("keys.savedPlainSub") : t("keys.savedSub")}
      </Text>

      <TouchableOpacity
        style={[styles.button, styles.buttonPrimary]}
        onPress={handleReset}
      >
        <Text style={[styles.buttonText, styles.buttonTextPrimary]}>{t("keys.done")}</Text>
      </TouchableOpacity>
    </View>
  );

  const renderImportEnterKeyState = () => (
    <View style={styles.container}>
      <Text style={styles.title}>{importKind === "EC" ? t("keys.importEcKey") : t("keys.importKey")}</Text>

      <Text style={styles.description}>
        {importKind === "EC" ? t("keys.importEcKeyDesc") : t("keys.importKeyDesc")}
      </Text>

      <View style={styles.inputGroup}>
        <Text style={styles.inputLabel}>{t("keys.privateKey")}</Text>
        <TextInput
          style={[styles.input, styles.inputMultiline]}
          value={privateKeyInput}
          onChangeText={setPrivateKeyInput}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          multiline
          numberOfLines={3}
          placeholder={t("keys.privateKeyPh")}
        />
      </View>

      {errorMessage ? <Text style={styles.error}>{errorMessage}</Text> : null}

      <View style={styles.buttonRow}>
        <TouchableOpacity
          style={[styles.button, styles.buttonPrimary, styles.buttonFlex]}
          onPress={handleImportKey}
          disabled={isLoading}
        >
          <Text style={[styles.buttonText, styles.buttonTextPrimary]}>
            {isLoading ? t("keys.importing") : t("keys.importKeyBtn")}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.button, styles.buttonFlex]}
          onPress={handleReset}
          disabled={isLoading}
        >
          <Text style={[styles.buttonText, styles.buttonTextPrimary]}>{t("keys.cancel")}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );

  const renderImportPasswordState = () => (
    <View style={styles.container}>
      <Text style={styles.title}>{t("keys.setPassword")}</Text>

      <View style={styles.walletInfo}>
        <Text style={styles.label}>{t("keys.yourAddress")}</Text>
        <Text style={styles.address} selectable>
          {walletAddress}
        </Text>
      </View>

      <Text style={styles.description}>
        {t("keys.passwordNote")}
      </Text>

      <View style={styles.inputGroup}>
        <Text style={styles.inputLabel}>{t("keys.password")}</Text>
        <PasswordInput
          containerStyle={styles.input}
          inputStyle={styles.passwordText}
          value={password}
          onChangeText={setPassword}
          placeholder={t("keys.enterPassword")}
          testID="keys-import-password"
        />
      </View>

      <View style={styles.inputGroup}>
        <Text style={styles.inputLabel}>{t("keys.confirmPassword")}</Text>
        <PasswordInput
          containerStyle={styles.input}
          inputStyle={styles.passwordText}
          value={confirmPassword}
          onChangeText={setConfirmPassword}
          placeholder={t("keys.confirmPassword2")}
          testID="keys-import-confirm-password"
        />
      </View>

      {errorMessage ? <Text style={styles.error}>{errorMessage}</Text> : null}

      <View style={styles.buttonRow}>
        <TouchableOpacity
          style={[styles.button, styles.buttonPrimary, styles.buttonFlex]}
          onPress={handleSaveImportedWallet}
          disabled={isLoading}
        >
          <Text style={[styles.buttonText, styles.buttonTextPrimary]}>
            {isLoading ? t("keys.saving") : t("keys.saveWallet")}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.button, styles.buttonFlex]}
          onPress={handleReset}
          disabled={isLoading}
        >
          <Text style={[styles.buttonText, styles.buttonTextPrimary]}>{t("keys.cancel")}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );

  const renderLoadFilePasswordState = () => {
    const isPlain = isPlainWalletJson(loadedFileContent ?? "");
    return (
    <View style={styles.container}>
      <Text style={styles.title}>{t("keys.loadTitle")}</Text>

      <Text style={styles.description}>
        {isPlain ? t("keys.fileNotEncrypted") : t("keys.fileEncryptedDesc")}
      </Text>

      {!isPlain && (
        <View style={styles.inputGroup}>
          <Text style={styles.inputLabel}>{t("keys.password")}</Text>
          <PasswordInput
            containerStyle={styles.input}
            inputStyle={styles.passwordText}
            value={loadFilePassword}
            onChangeText={setLoadFilePassword}
            placeholder={t("wallet.passwordPlaceholder")}
            testID="keys-load-file-password"
          />
        </View>
      )}

      {errorMessage ? <Text style={styles.error}>{errorMessage}</Text> : null}

      <View style={styles.buttonRow}>
        <TouchableOpacity
          style={[styles.button, styles.buttonPrimary, styles.buttonFlex]}
          onPress={handleLoadWalletFromFile}
          disabled={isLoading}
        >
          <Text style={[styles.buttonText, styles.buttonTextPrimary]}>
            {isLoading ? t("keys.loading") : t("keys.loadWalletBtn")}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.button, styles.buttonFlex]}
          onPress={handleReset}
          disabled={isLoading}
        >
          <Text style={[styles.buttonText, styles.buttonTextPrimary]}>{t("keys.cancel")}</Text>
        </TouchableOpacity>
      </View>
    </View>
    );
  };

  const renderOldWalletOldPasswordState = () => (
    <View style={styles.container}>
      <Text style={styles.title}>{t("keys.oldTitle")}</Text>

      <Text style={styles.description}>
        {t("keys.oldDesc")}
      </Text>

      <View style={styles.inputGroup}>
        <Text style={styles.inputLabel}>{t("keys.oldWalletPassword")}</Text>
        <PasswordInput
          containerStyle={styles.input}
          inputStyle={styles.passwordText}
          value={oldWalletPassword}
          onChangeText={setOldWalletPassword}
          placeholder={t("keys.oldPwPh")}
          testID="keys-old-wallet-password"
        />
      </View>

      {errorMessage ? <Text style={styles.error}>{errorMessage}</Text> : null}

      <View style={styles.buttonRow}>
        <TouchableOpacity
          style={[styles.button, styles.buttonPrimary, styles.buttonFlex]}
          onPress={handleDecryptOldWallet}
          disabled={isLoading}
        >
          <Text style={[styles.buttonText, styles.buttonTextPrimary]}>
            {isLoading ? t("keys.decrypting") : t("keys.continue")}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.button, styles.buttonFlex]}
          onPress={handleReset}
          disabled={isLoading}
        >
          <Text style={[styles.buttonText, styles.buttonTextPrimary]}>{t("keys.cancel")}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );

  const renderOldWalletNewPasswordState = () => (
    <View style={styles.container}>
      <Text style={styles.title}>{t("keys.setPassword")}</Text>

      <View style={styles.walletInfo}>
        <Text style={styles.label}>{t("keys.yourAddress")}</Text>
        <Text style={styles.address} selectable>
          {walletAddress}
        </Text>
      </View>

      <Text style={styles.description}>
        {t("keys.passwordNote")}
      </Text>

      <Text style={styles.description}>
        {t("keys.passwordOptional")}
      </Text>

      <View style={styles.inputGroup}>
        <Text style={styles.inputLabel}>{t("keys.password")}</Text>
        <PasswordInput
          containerStyle={styles.input}
          inputStyle={styles.passwordText}
          value={password}
          onChangeText={setPassword}
          placeholder={t("keys.enterPassword")}
          testID="keys-old-new-password"
        />
      </View>

      <View style={styles.inputGroup}>
        <Text style={styles.inputLabel}>{t("keys.confirmPassword")}</Text>
        <PasswordInput
          containerStyle={styles.input}
          inputStyle={styles.passwordText}
          value={confirmPassword}
          onChangeText={setConfirmPassword}
          placeholder={t("keys.confirmPassword2")}
          testID="keys-old-confirm-password"
        />
      </View>

      {password ? (
        <Text style={styles.passwordHint}>{t("keys.passwordHint")}</Text>
      ) : null}

      {errorMessage ? <Text style={styles.error}>{errorMessage}</Text> : null}

      <View style={styles.buttonRow}>
        <TouchableOpacity
          style={[styles.button, styles.buttonPrimary, styles.buttonFlex]}
          onPress={handleSaveOldWallet}
          disabled={isLoading}
        >
          <Text style={[styles.buttonText, styles.buttonTextPrimary]}>
            {isLoading ? t("keys.saving") : t("keys.saveWallet")}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.button, styles.buttonFlex]}
          onPress={handleReset}
          disabled={isLoading}
        >
          <Text style={[styles.buttonText, styles.buttonTextPrimary]}>{t("keys.cancel")}</Text>
        </TouchableOpacity>
      </View>

      <TouchableOpacity
        style={[styles.button, styles.buttonOutline]}
        onPress={handleSaveOldWalletWithoutPassword}
        disabled={isLoading}
        testID="old-wallet-save-without-password"
      >
        <Text style={[styles.buttonText, styles.buttonOutlineText]}>
          {t("keys.saveWithoutPassword")}
        </Text>
      </TouchableOpacity>
    </View>
  );

  return (
    <ScrollView style={styles.scrollView}>
      <View style={styles.header}>
        <Text style={styles.headerTitle}>{t("keys.manageKeys")}</Text>
      </View>

      {isLoading &&
      step === "idle" &&
      importStep === "idle" &&
      loadFileStep === "idle" ? (
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" />
        </View>
      ) : oldWalletStep === "enterOldPassword" ? (
        renderOldWalletOldPasswordState()
      ) : oldWalletStep === "enterNewPassword" ||
        oldWalletStep === "saving" ? (
        renderOldWalletNewPasswordState()
      ) : oldWalletStep === "done" ? (
        renderDoneState()
      ) : loadFileStep === "enterPassword" || loadFileStep === "loading" ? (
        renderLoadFilePasswordState()
      ) : loadFileStep === "done" ? (
        renderDoneState()
      ) : importStep === "enterKey" ? (
        renderImportEnterKeyState()
      ) : importStep === "enterPassword" || importStep === "saving" ? (
        renderImportPasswordState()
      ) : importStep === "done" ? (
        renderDoneState()
      ) : step === "idle" ? (
        renderIdleState()
      ) : step === "created" ? (
        renderCreatedState()
      ) : step === "enterPassword" || step === "saving" ? (
        renderPasswordState()
      ) : step === "done" ? (
        renderDoneState()
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme) => ({
  scrollView: {
    flex: 1,
    backgroundColor: theme.colors.groupped.background,
  },
  header: {
    padding: theme.margins.lg,
    backgroundColor: theme.colors.header.background,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  headerTitle: {
    fontSize: 22,
    fontWeight: "700",
    color: theme.colors.text.primary,
  },
  container: {
    padding: theme.margins.lg,
  },
  title: {
    fontSize: 20,
    fontWeight: "700",
    color: theme.colors.text.primary,
    marginBottom: theme.margins.md,
  },
  successText: {
    color: theme.colors.accent?.emerald ?? theme.colors.primary,
  },
  description: {
    fontSize: 14,
    color: theme.colors.text.secondary,
    marginBottom: theme.margins.lg,
    lineHeight: 20,
  },
  warning: {
    fontSize: 14,
    color: theme.colors.text.secondary,
    marginBottom: theme.margins.lg,
    lineHeight: 20,
    backgroundColor: theme.colors.surfacePressed,
    padding: theme.margins.md,
    borderRadius: theme.borderRadius.md,
  },
  walletInfo: {
    backgroundColor: theme.colors.groupped.surface,
    padding: theme.margins.md,
    borderRadius: theme.borderRadius.xl,
    marginBottom: theme.margins.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  label: {
    fontSize: 12,
    fontWeight: "600",
    color: theme.colors.text.secondary,
    marginBottom: theme.margins.xs,
  },
  address: {
    fontSize: 14,
    color: theme.colors.text.primary,
    fontFamily: Platform.select({
      ios: "Menlo",
      android: "monospace",
      web: "monospace",
    }),
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    marginTop: theme.margins.sm,
    gap: theme.margins.xs,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: theme.colors.text.secondary,
  },
  statusDotUnlocked: {
    backgroundColor: theme.colors.accent?.emerald ?? theme.colors.primary,
  },
  keyList: { marginTop: 10, gap: 8 },
  keyRow: { gap: 2 },
  statusText: {
    fontSize: 14,
    color: theme.colors.text.secondary,
  },
  inputGroup: {
    marginBottom: theme.margins.md,
  },
  inputLabel: {
    fontSize: 13,
    fontWeight: "600",
    color: theme.colors.text.primary,
    marginBottom: theme.margins.xs,
  },
  input: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.groupped.surface,
    color: theme.colors.text.primary,
    borderRadius: theme.borderRadius.md,
    padding: theme.margins.md,
    fontSize: 14,
  },
  passwordText: {
    color: theme.colors.text.primary,
    fontSize: 14,
  },
  passwordHint: {
    fontSize: 12,
    color: theme.colors.text.secondary,
    marginTop: 6,
    marginBottom: theme.margins.sm,
    lineHeight: 17,
  },
  passwordStrength: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: 6,
    color: theme.colors.text.secondary,
  },
  passwordStrengthWeak: {
    color: theme.colors.error,
  },
  passwordStrengthStrong: {
    color: theme.colors.positive,
  },
  changePwdBox: {
    marginTop: theme.margins.md,
    padding: theme.margins.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.groupped.surface,
  },
  changePwdSpaced: {
    marginTop: theme.margins.md,
  },
  inputMultiline: {
    minHeight: 80,
    fontFamily: Platform.select({
      ios: "Menlo",
      android: "monospace",
      web: "monospace",
    }),
  },
  error: {
    fontSize: 14,
    color: theme.colors.accent?.red ?? theme.colors.text.secondary,
    marginBottom: theme.margins.md,
  },
  button: {
    backgroundColor: theme.colors.primary,
    borderRadius: 10,
    paddingVertical: 15,
    paddingHorizontal: theme.margins.md,
    alignItems: "center",
    marginTop: theme.margins.sm,
  },
  buttonText: {
    fontSize: 16,
    color: "#FFFFFF",
    fontWeight: "600",
  },
  buttonPrimary: {},
  buttonTextPrimary: {},
  buttonRow: {
    flexDirection: "row",
    gap: theme.margins.sm,
  },
  buttonFlex: {
    flex: 1,
  },
  buttonOutline: {
    backgroundColor: "transparent",
    borderWidth: 1,
    borderColor: theme.colors.primary,
  },
  buttonOutlineText: {
    color: theme.colors.primary,
  },
  loadingContainer: {
    padding: theme.margins.xl,
    alignItems: "center",
  },
}));
