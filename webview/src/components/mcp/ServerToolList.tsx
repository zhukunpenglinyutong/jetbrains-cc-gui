import type { McpTool } from './types';
import { getToolIcon } from './utils';

export interface ServerToolListProps {
  tools: McpTool[];
  onToolHover: (tool: McpTool | null, position?: { x: number; y: number }) => void;
}

export function ServerToolList({ tools, onToolHover }: ServerToolListProps) {
  return (
    <div className="sidebar-tool-list">
      {tools.map((tool, index) => (
        <ServerToolItem key={index} tool={tool} onToolHover={onToolHover} />
      ))}
    </div>
  );
}

interface ServerToolItemProps {
  tool: McpTool;
  onToolHover: (tool: McpTool | null, position?: { x: number; y: number }) => void;
}

/**
 * Single tool row with hover-to-view details
 */
function ServerToolItem({ tool, onToolHover }: ServerToolItemProps) {
  return (
    <div
      className="sidebar-tool-item"
      title={tool.description || tool.name}
      onMouseEnter={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        onToolHover(tool, {
          x: rect.right + 8,
          y: rect.top
        });
      }}
      onMouseLeave={() => {
        onToolHover(null);
      }}
    >
      <span className={`codicon tool-icon ${getToolIcon(tool.name)}`}></span>
      <div className="tool-info">
        <span className="tool-name-text">{tool.name}</span>
      </div>
    </div>
  );
}
