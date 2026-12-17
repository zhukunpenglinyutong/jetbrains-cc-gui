package com.github.claudecodegui.usage;

import javax.imageio.ImageIO;
import javax.imageio.stream.MemoryCacheImageInputStream;
import java.awt.datatransfer.DataFlavor;
import java.awt.datatransfer.Transferable;
import java.awt.datatransfer.UnsupportedFlavorException;
import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.Base64;

/** A locally rendered usage poster. Do not forward arbitrary Webview bytes to disk. */
record UsageImage(BufferedImage image) implements Transferable {
    static UsageImage decode(String base64) throws IOException {
        if (base64.length() > 4_000_000) {
            throw new IOException("Usage image too large");
        }
        byte[] bytes = Base64.getDecoder().decode(base64);
        var reader = ImageIO.getImageReadersByFormatName("png").next();
        try (var input = new MemoryCacheImageInputStream(new ByteArrayInputStream(bytes))) {
            reader.setInput(input, true, true);
            // Check the header before allocating a raster, even for a tiny compressed input.
            if (reader.getWidth(0) != 1260 || reader.getHeight(0) < 1500 || reader.getHeight(0) > 2200) {
                throw new IOException("Unexpected poster size");
            }
            return new UsageImage(reader.read(0));
        } finally {
            reader.dispose();
        }
    }

    void save(Path path) throws IOException {
        try (var output = Files.newOutputStream(path, StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING,
                LinkOption.NOFOLLOW_LINKS)) {
            if (!ImageIO.write(image, "png", output)) {
                throw new IOException("PNG writer unavailable");
            }
        }
    }

    @Override
    public DataFlavor[] getTransferDataFlavors() {
        return new DataFlavor[]{DataFlavor.imageFlavor};
    }

    @Override
    public boolean isDataFlavorSupported(DataFlavor flavor) {
        return DataFlavor.imageFlavor.equals(flavor);
    }

    @Override
    public BufferedImage getTransferData(DataFlavor flavor) throws UnsupportedFlavorException {
        if (!isDataFlavorSupported(flavor)) {
            throw new UnsupportedFlavorException(flavor);
        }
        return image;
    }
}
