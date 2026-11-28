import * as React from 'react';
import { TextInput, TouchableOpacity, View, type TextInputProps } from 'react-native';
import type { StyleProp, TextStyle, ViewStyle } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useTranslation } from 'react-i18next';
import { EyeIcon, EyeOffIcon } from '@/components/Icons';

type PasswordInputProps = Omit<TextInputProps, 'secureTextEntry' | 'style'> & {
  /** Style for the bordered row (the caller's existing input style). */
  containerStyle?: StyleProp<ViewStyle>;
  /** Style for the text itself (flex: 1 is applied on top). */
  inputStyle?: StyleProp<TextStyle>;
  /** Test id for the eye button; defaults to `${testID}-toggle`. */
  toggleTestID?: string;
};

/**
 * Wallet password input with a show/hide toggle.
 *
 * Every encryption-password field uses this so the user can verify what they
 * typed before saving (a typo in a new wallet password cannot be recovered).
 * The toggle is an accessibility-labelled button and never logs or stores the
 * value.
 */
const PasswordInput = React.forwardRef<TextInput, PasswordInputProps>(function PasswordInput(
  { containerStyle, inputStyle, toggleTestID, testID, ...rest },
  ref,
) {
  const { t } = useTranslation();
  const { theme } = useUnistyles();
  const [visible, setVisible] = React.useState(false);

  return (
    <View style={[s.container, containerStyle]}>
      <TextInput
        {...rest}
        ref={ref}
        testID={testID}
        style={[s.input, { color: theme.colors.text.primary }, inputStyle]}
        secureTextEntry={!visible}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        importantForAutofill="no"
        textContentType="none"
      />
      <TouchableOpacity
        style={s.toggle}
        onPress={() => setVisible((v) => !v)}
        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
        accessibilityRole="button"
        accessibilityLabel={visible ? t('keys.hidePassword') : t('keys.showPassword')}
        testID={toggleTestID ?? (testID ? `${testID}-toggle` : 'password-toggle')}
      >
        {visible ? (
          <EyeOffIcon size={20} color={theme.colors.text.secondary} />
        ) : (
          <EyeIcon size={20} color={theme.colors.text.secondary} />
        )}
      </TouchableOpacity>
    </View>
  );
});

export default PasswordInput;

const s = StyleSheet.create(() => ({
  container: {
    position: 'relative',
    flexDirection: 'row',
    alignItems: 'center',
  },
  input: {
    flex: 1,
    padding: 0,
    paddingRight: 34,
  },
  toggle: {
    position: 'absolute',
    right: 2,
    top: 0,
    bottom: 0,
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
}));
