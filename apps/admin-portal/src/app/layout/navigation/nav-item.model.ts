export interface NavItem {
  readonly label: string;
  readonly icon: string;
  readonly route: string;
  readonly permission?: string;
}

/** A labelled section of the sidebar. */
export interface NavGroup {
  readonly label: string;
  readonly items: readonly NavItem[];
}
