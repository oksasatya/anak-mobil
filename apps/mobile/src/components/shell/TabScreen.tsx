import type { ReactNode } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AmMaterial } from "@/components/material";
import { useTheme } from "@/theme";

import { dockClearance } from "./dock";

export interface TabScreenProps {
  readonly children: ReactNode;
}

/**
 * What every tab's content sits in.
 *
 * The tab bar is absolutely positioned so AmGround shows through it, which
 * takes it out of the layout flow — so every screen owes its own bottom
 * inset, and owing it once here is better than owing it in five screens.
 *
 * That inset is `dockClearance`, not `useBottomTabBarHeight()`: the bar now
 * floats above the bottom edge, and the navigator measures the bar without
 * the gap beneath it.
 *
 * `flexGrow: 1` on the content container lets a short screen centre itself
 * with a plain `flex: 1` child, which is what the empty tabs do.
 *
 * # Why the status bar has a strip behind it
 *
 * `paddingTop` puts the first line below the notch AT REST, and does nothing
 * once the list scrolls: the content slides straight up under the clock, and
 * "MOBIL AKTIF" ends up printed through "20.06". The bottom never had this
 * problem because the dock is a floating pill on the `chrome` material, so
 * content passing under it reads as glass rather than as a collision.
 *
 * The top now gets the same answer, which is also what §77 means by `chrome`
 * — "app bar, tab bar, floating AI entry, the most glass". One strip, exactly
 * the safe-area inset tall, painted over the scroll. Content still travels
 * under it, which is the iOS behaviour people expect; it just stops being
 * legible while it does.
 *
 * `pointerEvents="none"` because it is paint, not a surface: a control sitting
 * under the inset must still be tappable, and on a device with no notch this
 * strip can be as little as 20 pt over real content.
 */
export function TabScreen({ children }: TabScreenProps) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const padding = {
    padding: theme.pagePadding,
    paddingTop: insets.top + theme.space[4],
    paddingBottom: dockClearance(insets.bottom) + theme.space[5],
    gap: theme.space[5],
  };

  // The add button used to be rendered HERE, and it was drawn UNDERNEATH the
  // tab bar: a screen is a child of the navigator, and the navigator paints
  // its bar over every screen. It now lives beside <Tabs> in (app)/_layout.tsx,
  // which is the only place in the tree that is above the bar.
  return (
    <View style={styles.fill}>
      <ScrollView contentContainerStyle={[styles.grow, padding]}>{children}</ScrollView>
      {insets.top > 0 ? (
        <View
          pointerEvents="none"
          // Paint, so it should not be reachable by touch OR by a screen
          // reader. `pointerEvents` handles the first; these handle the
          // second explicitly rather than relying on the AmMaterial inside
          // happening to render no focusable child.
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[styles.topScrim, { height: insets.top }]}
        >
          {/*
            `edge={false}` and a squared radius: AmMaterial's glass edge is a
            highlight on the TOP border, which here would draw a hairline along
            the very top of the screen, and its default 16 pt radius would round
            two corners that have a bezel behind them rather than a card.
          */}
          <AmMaterial role="chrome" edge={false} style={[styles.fill, styles.square]}>
            {null}
          </AmMaterial>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  grow: { flexGrow: 1 },
  topScrim: { position: "absolute", top: 0, left: 0, right: 0 },
  square: { borderRadius: 0 },
});
