import type { Link } from "./dmoz-client.ts";

export interface LinkWithCategory extends Link {
  categoryName: string;
  categoryLinkCountSubtree: number;
}
