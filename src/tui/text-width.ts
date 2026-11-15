// Native text metrics must use the same terminal policy as mounted text rows.
import { type RenderContext, TextBuffer, TextBufferView } from "@opentui/core";

export function createTextMeasure(ctx: RenderContext) {
  let policy = ctx.widthMethod;
  let buffer = TextBuffer.create(policy, ctx.nativeScene);
  let view = TextBufferView.create(buffer);
  view.setWrapMode("none");
  const dispose = () => {
    view.destroy();
    buffer.destroy();
  };
  return {
    measure(text: string): number {
      if (policy !== ctx.widthMethod) {
        dispose();
        policy = ctx.widthMethod;
        buffer = TextBuffer.create(policy, ctx.nativeScene);
        view = TextBufferView.create(buffer);
        view.setWrapMode("none");
      }
      buffer.setText(text);
      return view.logicalLineInfo.lineWidthColsMax;
    },
    dispose,
  };
}
