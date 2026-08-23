import Ionicons from "@expo/vector-icons/Ionicons";
import { useState } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type KeyboardTypeOptions,
  type TextInputProps,
  type ViewStyle,
} from "react-native";

import { useTheme } from "@/theme";

/**
 * Width reserved on the right of a password field for the reveal button.
 *
 * 44 is the touch-target floor, and the input needs to stop before it —
 * otherwise a long password slides underneath the icon and the last characters
 * are unreadable at exactly the moment someone is checking them.
 */
const REVEAL_HIT = 44;

export interface AmTextFieldProps {
  readonly label: string;
  readonly value: string;
  readonly onChangeText: (value: string) => void;
  readonly placeholder?: string;
  readonly hint?: string;
  readonly error?: string;
  readonly disabled?: boolean;
  readonly secureTextEntry?: boolean;
  readonly keyboardType?: KeyboardTypeOptions;
  readonly autoCapitalize?: TextInputProps["autoCapitalize"];
  readonly autoCorrect?: boolean;
  /** Password-manager and keyboard hints. "email" | "username" | "new-password" | "current-password". */
  readonly autoComplete?: TextInputProps["autoComplete"];
  readonly textContentType?: TextInputProps["textContentType"];
  readonly maxLength?: number;
  readonly style?: ViewStyle;
}

/**
 * docs/design.md §44: height 48-52, radius 12, neutral border, and the label
 * is ALWAYS visible — structured automotive data must never rely on a
 * placeholder that vanishes the moment someone types.
 *
 * The input text is `body-lg` (16px). AM-26's definition of done frames this
 * as stopping iOS auto-zoom; a native React Native app has no auto-zoom (that
 * is mobile Safari behaviour), so here 16 is a legibility floor rather than a
 * zoom guard. The number is the same either way.
 */
export function AmTextField({
  label,
  value,
  onChangeText,
  placeholder,
  hint,
  error,
  disabled = false,
  secureTextEntry,
  keyboardType,
  autoCapitalize,
  autoCorrect,
  autoComplete,
  textContentType,
  maxLength,
  style,
}: AmTextFieldProps) {
  const theme = useTheme();
  const [focused, setFocused] = useState(false);
  // Reset is deliberately absent: the reveal lasts as long as the screen
  // does. Someone who turned it on is mid-correction, and hiding it again on
  // every blur is the app second-guessing a choice they just made.
  const [revealed, setRevealed] = useState(false);

  // The type token carries `lineHeight: 24`. A single-line TextInput has no
  // lines to space, so what the property actually does here is make the text's
  // vertical placement depend on WHEN the native layout runs: on a cold launch
  // it centres, and after a re-layout it drops to the bottom of the box and
  // stays there. A Metro fast refresh is the reliable way to trigger that, so
  // in development the field is centred until something reloads and off-centre
  // for the rest of the session — which is worse than being wrong outright,
  // because it looks fine at exactly the moment you go to check it.
  //
  // Measured rather than inferred: at lineHeight 60 the text sat 55px lower
  // still, so the property is genuinely what drives the placement, and with it
  // omitted the text stayed centred across a refresh that moved it before.
  //
  // `textAlignVertical` cannot rescue it — that prop is Android-only.
  //
  // Dropped by omission rather than by `lineHeight: undefined`, which does NOT
  // unset it: RN keeps the key and the native side reads it as a collapsed line
  // box, measurably worse than leaving the 24 in place. Everything else in the
  // token still flows through, so a field added to the scale reaches the input
  // without a change here.
  const { lineHeight: _lineHeight, ...inputType } = theme.type["body-lg"];

  const borderColor = error
    ? theme.color.semantic.danger
    : focused
      ? theme.color.accent
      : theme.color.border;

  return (
    <View style={[{ gap: theme.space[2] }, style]}>
      <Text style={[theme.type.label, { color: theme.color.textSecondary }]}>{label}</Text>
      <View style={styles.field}>
        <TextInput
          accessibilityLabel={label}
          accessibilityHint={error ?? hint}
          editable={!disabled}
          value={value}
          onChangeText={onChangeText}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          placeholder={placeholder}
          placeholderTextColor={theme.color.textTertiary}
          secureTextEntry={secureTextEntry && !revealed}
          keyboardType={keyboardType}
          autoCapitalize={autoCapitalize}
          autoCorrect={autoCorrect}
          autoComplete={autoComplete}
          textContentType={textContentType}
          maxLength={maxLength}
          style={[
            inputType,
            styles.input,
            {
              minHeight: 52,
              paddingLeft: theme.space[4],
              paddingRight: secureTextEntry ? REVEAL_HIT : theme.space[4],
              borderRadius: theme.radius.md,
              borderWidth: 1,
              borderColor,
              // A form is `working`: solid, read to make a decision.
              backgroundColor: theme.material.working.solid,
              color: theme.color.textPrimary,
              opacity: disabled ? 0.45 : 1,
            },
          ]}
        />
        {/*
          Overlaid rather than laid out beside the input, because the border and
          background belong to the TextInput itself. A row wrapper would have to
          take them over, and moving the border is how the vertical centring
          above gets broken a second time.

          `keyboardShouldPersistTaps="handled"` on both auth screens is what
          makes one tap enough — without it the first tap only dismisses the
          keyboard and the button appears dead.
        */}
        {secureTextEntry ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={revealed ? "Sembunyikan kata sandi" : "Tampilkan kata sandi"}
            accessibilityState={{ selected: revealed }}
            disabled={disabled}
            onPress={() => setRevealed((shown) => !shown)}
            style={styles.reveal}
          >
            <Ionicons
              name={revealed ? "eye-off-outline" : "eye-outline"}
              size={20}
              color={theme.color.textTertiary}
            />
          </Pressable>
        ) : null}
      </View>
      {error ? (
        <Text
          accessibilityLiveRegion="polite"
          style={[theme.type.caption, { color: theme.color.semanticText.danger }]}
        >
          {error}
        </Text>
      ) : hint ? (
        <Text style={[theme.type.caption, { color: theme.color.textTertiary }]}>{hint}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  // Positioning context for the reveal button. No border and no background
  // here — both stay on the TextInput, where they already were.
  field: { position: "relative", justifyContent: "center" },
  // Android only — iOS has no equivalent, and centres a single-line field
  // itself once the token's lineHeight is out of the way.
  input: { textAlignVertical: "center" },
  // Full height rather than a fixed square: the hit area then matches the
  // field, so a tap near the top or bottom edge still lands.
  reveal: {
    position: "absolute",
    right: 0,
    top: 0,
    bottom: 0,
    width: REVEAL_HIT,
    alignItems: "center",
    justifyContent: "center",
  },
});
