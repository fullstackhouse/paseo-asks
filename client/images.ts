// The react-native entry re-exports the ui one, and is what the preview mocks.
import * as hostUi from "@getpaseo/plugin/client/react-native";
import type { ComponentRef, ForwardRefExoticComponent, RefAttributes } from "react";
import type { TextInputProps } from "react-native";
import type { AskImage } from "../shared/images";

// COMPAT(pluginImages): FSH apps with plugin image input give `TextInput` an `onPasteImages` prop (web: a paste holding
// images; native: the OS paste menu) and export `useImagePicker`. Typed locally until the npm SDK has them. Older apps
// ignore the prop and leave the hook undefined, so the reply box offers no image button there.

/** The host's `TextInput`, with the paste prop older hosts ignore. */
export const PasteTextInput = hostUi.TextInput as ForwardRefExoticComponent<
  TextInputProps & { onPasteImages?: (images: AskImage[]) => void } & RefAttributes<ComponentRef<typeof hostUi.TextInput>>
>;

type ImagePicker = { pickImages(): Promise<AskImage[]> };

/** Opens the photo library on native, a file dialog on desktop and web; `[]` when cancelled. Undefined on older hosts. */
export const useImagePicker = (hostUi as { useImagePicker?: () => ImagePicker }).useImagePicker;

/** Calls `useImagePicker` on every render where the host has it, nothing where it doesn't: fixed per bundle. */
export const useOptionalImagePicker: () => ImagePicker | undefined = useImagePicker ?? (() => undefined);

export const imageUri = (image: AskImage): string => `data:${image.mimeType};base64,${image.data}`;
