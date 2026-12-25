import { ContentVariableNodeView } from './ContentVariableNodeView';
import { Node } from '@tiptap/core';
import { ReactNodeViewRenderer } from '@tiptap/react';

/**
 * TipTap node extension for content variables (%VAR%).
 * Renders as styled inline chips in the editor.
 * Non-editable (atom) — click the × to delete, use toolbar to insert.
 *
 * HTML representation: <span data-content-variable="COMPANY_NAME"></span>
 * Storage representation: %COMPANY_NAME%
 *
 * The conversion between %VAR% ↔ <span> happens in prepareVarsForEditor()
 * and serializeVarsForStorage() (called by RichTextEditor on load/save).
 */
export const ContentVariableNode = Node.create({
  name: 'contentVariable',
  group: 'inline',
  inline: true,
  atom: true,

  addAttributes() {
    return {
      variableName: { default: '' },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'span[data-content-variable]',
        getAttrs(node) {
          return {
            variableName:
              (node as HTMLElement).getAttribute('data-content-variable') ?? '',
          };
        },
      },
    ];
  },

  renderHTML({ node }) {
    return ['span', { 'data-content-variable': node.attrs.variableName }];
  },

  addNodeView() {
    return ReactNodeViewRenderer(ContentVariableNodeView);
  },
});

// ─── HTML ↔ Storage Transforms ──────────────────────────────────────────────

// Pure markup transforms are shared with the markdown pipeline without importing editor packages.
export {
  prepareVarsForEditor,
  serializeVarsForStorage,
} from '@/core/lib/content/content-variable-markup';
