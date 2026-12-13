/** A quiet activity indicator. The surrounding control supplies the accessible label. */
export function PendingDots(props: { class?: string }) {
  return (
    <span class={`flex items-center ${props.class ?? "gap-1 px-2.5 py-2 text-muted-foreground/50"}`} aria-hidden="true">
      <span class="tool-dot size-1 rounded-full bg-current" />
      <span class="tool-dot size-1 rounded-full bg-current" style={{ "animation-delay": "150ms" }} />
      <span class="tool-dot size-1 rounded-full bg-current" style={{ "animation-delay": "300ms" }} />
    </span>
  );
}
