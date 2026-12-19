import React from "react";
import { Pressable, xcss } from "@forge/react";

const targetStyle = {
  minHeight: "44px",
  minWidth: "44px",
  borderRadius: "border.radius",
};

const styles = {
  default: xcss({
    ...targetStyle,
    color: "color.text",
    backgroundColor: "color.background.neutral",
    ":hover": { backgroundColor: "color.background.neutral.hovered" },
    ":active": { backgroundColor: "color.background.neutral.pressed" },
  }),
  primary: xcss({
    ...targetStyle,
    color: "color.text.inverse",
    backgroundColor: "color.background.brand.bold",
    ":hover": { backgroundColor: "color.background.brand.bold.hovered" },
    ":active": { backgroundColor: "color.background.brand.bold.pressed" },
  }),
  disabled: xcss({
    ...targetStyle,
    color: "color.text.disabled",
    backgroundColor: "color.background.disabled",
  }),
};

export default function RunButton({ appearance = "default", isDisabled, onClick, children }) {
  return (
    <Pressable
      isDisabled={isDisabled}
      onClick={onClick}
      paddingInline="space.150"
      xcss={styles[isDisabled ? "disabled" : appearance]}
    >
      {children}
    </Pressable>
  );
}
