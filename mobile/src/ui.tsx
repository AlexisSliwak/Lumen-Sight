import React from "react";
import { Alert, Pressable, StyleSheet, Text, TextInput, View } from "react-native";

export function confirm(title: string, message: string): Promise<boolean> {
  return new Promise((resolve) =>
    Alert.alert(
      title,
      message,
      [
        { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
        { text: "Confirm", onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    ),
  );
}
export function observation(value: number | null): string {
  return value === null ? "Not observed" : new Date(value).toLocaleString();
}
export function Button({
  title,
  accessibilityLabel = title,
  onPress,
  disabled = false,
  tone = "primary",
  selected,
}: {
  title: string;
  accessibilityLabel?: string;
  onPress: () => void;
  disabled?: boolean;
  tone?: "primary" | "quiet" | "danger";
  selected?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled, selected }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button, tone !== "primary" && styles.secondary,
        disabled && styles.disabled, pressed && styles.pressed,
      ]}
    >
      <Text style={[
        styles.buttonText, tone !== "primary" && styles.secondaryText, tone === "danger" && styles.danger,
      ]}>{title}</Text>
    </Pressable>
  );
}

export function SearchField({label, placeholder, value, onChange}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <View style={styles.searchRow}>
      <View style={styles.fill}>
        <Field label={label} placeholder={placeholder} value={value} onChange={onChange}/>
      </View>
      {!!value && <View>
        <Button title="Clear" accessibilityLabel="Clear search" tone="quiet" onPress={() => onChange("")}/>
      </View>}
    </View>
  );
}
export function Field({
  label,
  value,
  onChange,
  onFocus,
  onBlur,
  secret = false,
  editable = true,
  numeric = false,
  inputMode,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (text: string) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  secret?: boolean;
  editable?: boolean;
  numeric?: boolean;
  inputMode?: "url" | "email";
  placeholder?: string;
}) {
  return (
    <View>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={onChange}
        onFocus={onFocus}
        onBlur={onBlur}
        secureTextEntry={secret}
        editable={editable}
        autoCapitalize="none"
        autoCorrect={false}
        inputMode={inputMode}
        placeholder={placeholder}
        placeholderTextColor="#9eb3b3"
        keyboardType={numeric ? "number-pad" : "default"}
        style={styles.input}
      />
    </View>
  );
}

export const styles = StyleSheet.create({
  fill: { flex: 1 },
  root: { flex: 1, backgroundColor: "#e0f5ec" },
  dark: { backgroundColor: "#101b1e" },
  canvas: { flex: 1, backgroundColor: "#101b1e" },
  startup: { alignItems: "center", justifyContent: "center", gap: 12, padding: 20 },
  header: {
    paddingHorizontal: 18, paddingVertical: 13, flexDirection: "row",
    gap: 15, alignItems: "center", backgroundColor: "#132326",
  },
  settingsButton: {
    minHeight: 46, alignItems: "center", justifyContent: "center", paddingHorizontal: 10,
    borderWidth: 1, borderColor: "#365054", borderRadius: 12,
  },
  emblem: { flexDirection: "row", gap: 4, paddingLeft: 5, transform: [{ skewX: "-24deg" }] },
  slash: { width: 4, height: 26, borderRadius: 3, backgroundColor: "#9cedcf" },
  slashGold: { height: 18, marginTop: 8, backgroundColor: "#ffcf84" },
  brand: { color: "#f3f8f4", fontSize: 22, fontWeight: "700", letterSpacing: -0.6 },
  subtitle: { color: "#abbfbb", fontSize: 14, marginTop: 2 },
  content: { padding: 16, gap: 14, paddingBottom: 32 },
  title: { fontSize: 20, fontWeight: "700", letterSpacing: -0.4, color: "#f4f8f6", marginBottom: 4 },
  label: { color: "#c8d7d5", fontSize: 15, lineHeight: 21, marginVertical: 4 },
  kicker: { color: "#9ee8cb", fontWeight: "700", fontSize: 12, letterSpacing: 0.9 },
  note: { color: "#9eb3b3", fontSize: 13, lineHeight: 19 },
  highlight: { color: "#ffda93", fontSize: 15, fontWeight: "600" },
  paste: { minHeight: 100, maxHeight: 200, textAlignVertical: "top" },
  input: {
    minHeight: 48,
    borderWidth: 1,
    borderColor: "#506966",
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    color: "#f5f8f7",
    backgroundColor: "#101b1e",
  },
  button: {
    minHeight: 46, flexGrow: 1, justifyContent: "center", alignItems: "center",
    paddingHorizontal: 12, paddingVertical: 10, marginVertical: 3,
    backgroundColor: "#a2ebcf", borderRadius: 12,
  },
  buttonText: { color: "#11372d", fontSize: 14, fontWeight: "700" },
  secondary: { backgroundColor: "#24383b", borderWidth: 1, borderColor: "#365054" },
  secondaryText: { color: "#def0ea" },
  danger: { color: "#ffb5aa" },
  pressed: { opacity: 0.7 },
  disabled: { opacity: 0.45 },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 },
  reading: { flexGrow: 1, flexShrink: 1, flexBasis: 136 },
  searchRow: { flexDirection: "row", alignItems: "flex-end", gap: 8 },
  split: { flexDirection: "row" },
  rail: { width: 136, paddingHorizontal: 8, gap: 4 },
  railTab: { flexGrow: 0, alignItems: "flex-start", paddingHorizontal: 12 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 6, paddingHorizontal: 14, paddingVertical: 4 },
  card: {
    padding: 16, gap: 6, borderRadius: 18, borderWidth: 1, borderColor: "#2e4245",
    backgroundColor: "#19292c",
  },
  status: { paddingHorizontal: 16, paddingVertical: 3, fontSize: 14, color: "#cfdfdd" },
  // Reserve the prompt's natural height before the longer sign-in form scrolls.
  updateArea: { flexGrow: 0, flexShrink: 0, maxHeight: "40%" },
  updateBanner: {
    paddingHorizontal: 16, paddingVertical: 10, gap: 5, backgroundColor: "#192e2d",
    borderBottomWidth: 1, borderBottomColor: "#365054",
  },
  updateTitle: { color: "#a2ebcf", fontSize: 15, fontWeight: "600" },
  controls: { flexGrow: 0 },
  errorBox: { flexGrow: 0, backgroundColor: "#40272a" },
  error: { padding: 12, color: "#ffc6bc", lineHeight: 21 },
  tab: {
    flexGrow: 1, minHeight: 46, alignItems: "center", justifyContent: "center",
    paddingHorizontal: 4, borderBottomWidth: 2, borderColor: "#2e4446",
  },
  selected: { borderColor: "#9ce8ca" },
  tabText: { fontSize: 14, fontWeight: "600", color: "#c0d2d2", textTransform: "capitalize" },
  selectedText: { color: "#a2ebcf" },
  plot: {
    width: 154, height: 154, alignSelf: "center", marginVertical: 8, borderRadius: 12, backgroundColor: "#0f191c",
    borderWidth: 1, borderColor: "#2d4144",
  },
  plotDot: { position: "absolute", width: 4, height: 4, borderRadius: 2, backgroundColor: "#ffdb96" },
});
