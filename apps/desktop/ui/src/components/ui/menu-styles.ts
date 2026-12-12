/** The same action can be reached through the toolbar, a submenu or a right click. */
export const menuStyles = {
  content: "menu-pop z-50 overflow-hidden rounded-xl bg-popover p-1.5 text-popover-foreground",
  item: "menu-item relative flex cursor-pointer select-none items-center gap-2 rounded-md px-2 py-[var(--list-row-y)] text-sm outline-none transition-colors data-[disabled]:pointer-events-none data-[disabled]:opacity-40 data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground",
  // Reset the native hr border so the divider stays a single hairline.
  separator: "mx-2 my-1 h-px border-0 bg-border",
  label: "px-2 py-1 text-2xs font-medium text-muted-foreground",
};
