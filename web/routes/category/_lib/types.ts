export type Sort = "relevance" | "recent" | "az";

export interface TagChip {
  tag: string;
  count: number;
  href: string;
  active: boolean;
}

export interface RelatedCategory {
  id: number;
  label: string;
  href: string;
  linkCountSubtree: number;
}
