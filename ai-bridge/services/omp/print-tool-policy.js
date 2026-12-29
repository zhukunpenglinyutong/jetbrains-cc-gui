/**
 * OMP print mode ends at agent_end. A successful yield(result) explicitly
 * submits the answer without requiring another assistant message.
 */
export const ompPrintToolPolicy = {
  settleOnAgentEnd: true,
  isTerminalTool(event) {
    const details = event.result?.details;
    return event.toolName === 'yield' && !event.isError
      && details?.type === 'result' && details.status === 'success';
  },
};
