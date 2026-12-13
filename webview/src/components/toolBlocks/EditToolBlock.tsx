import { memo } from 'react';
import type { ToolInput, ToolResultBlock } from '../../types';
import EditToolGroupBlock from './EditToolGroupBlock';

export interface EditToolItem {
  name?: string;
  input?: ToolInput;
  result?: ToolResultBlock | null;
  toolId?: string;
}
export interface EditToolBlockProps {
  items: EditToolItem[];
  groupKey?: string;
  autoOpen?: boolean;
  live?: boolean;
}

// Keep the same list and preview state when a second call joins the first one.
export default memo(function EditToolBlock(props: EditToolBlockProps) {
  return <EditToolGroupBlock {...props} />;
});
