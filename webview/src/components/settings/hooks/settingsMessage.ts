export const sendToJava = (message: string) => {
  if (window.sendToJava) {
    window.sendToJava(message);
  }
};
