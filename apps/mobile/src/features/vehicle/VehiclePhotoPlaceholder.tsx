import Ionicons from "@expo/vector-icons/Ionicons";
import { StyleSheet, Text, View } from "react-native";

import { AmMaterial } from "@/components/material";
import { useTheme, type Theme } from "@/theme";

export interface VehiclePhotoPlaceholderProps {
  readonly caption?: string;
  /**
   * The shape of the well. 16:9 is the photo a car will get; a hero card uses
   * a shallower crop so the identity above it still leads.
   */
  readonly aspectRatio?: number;
  /**
   * Off when the well sits INSIDE another material. `AmMaterial` would
   * otherwise draw a second 1px border a few points inside the card's own,
   * which reads as a rendering fault rather than as a frame.
   */
  readonly edge?: boolean;
  readonly radius?: keyof Theme["radius"];
}

/**
 * docs/design.md §48: a car with no photo gets a neutral placeholder, never a
 * stock car that would imply the wrong model — and AM-113's technical note
 * says the same thing in the ticket's own words.
 *
 * There is no vehicle photo ANYWHERE yet: `VehicleResponse` carries no media
 * field, so every car reaches this component and it is the hero's real
 * appearance rather than a rare fallback. That is why it earns a composed
 * treatment — a graphite gradient with a generic outline glyph — instead of
 * the flat grey box it used to be. An outline glyph is neutral in the way §48
 * means: it is recognisably "a car", never recognisably somebody else's car.
 *
 * The gradient is drawn with `experimental_backgroundImage`, the same
 * mechanism and the same keyed-remount caveat as `AmGround`: RN 0.86 does not
 * repaint an existing view when the gradient string changes, so the layer is
 * keyed by theme. The key sits on the DECORATIVE layer only — remounting the
 * wrapper would take the caption with it for no reason.
 *
 * Everything inside is decorative or already said in words by the caller, so
 * the glyph is hidden from the screen reader and only the caption is read.
 */
export function VehiclePhotoPlaceholder({
  caption = "Belum ada foto",
  aspectRatio = 16 / 9,
  edge = true,
  radius = "lg",
}: VehiclePhotoPlaceholderProps) {
  const theme = useTheme();
  const { surfaceSubtle, surface, background } = theme.color;

  return (
    <AmMaterial role="working" radius={radius} edge={edge} style={[styles.frame, { aspectRatio }]}>
      <View
        key={theme.name}
        pointerEvents="none"
        style={[
          StyleSheet.absoluteFill,
          {
            experimental_backgroundImage: `linear-gradient(155deg, ${surfaceSubtle} 0%, ${surface} 52%, ${background} 100%)`,
          },
        ]}
      />
      <View
        accessibilityElementsHidden
        importantForAccessibility="no"
        style={{ marginBottom: theme.space[2] }}
      >
        <Ionicons name="car-sport-outline" size={52} color={theme.color.border} />
      </View>
      <Text style={[theme.type.micro, styles.centered, { color: theme.color.textTertiary }]}>
        {caption}
      </Text>
    </AmMaterial>
  );
}

const styles = StyleSheet.create({
  frame: { alignItems: "center", justifyContent: "center", overflow: "hidden" },
  centered: { textAlign: "center" },
});
