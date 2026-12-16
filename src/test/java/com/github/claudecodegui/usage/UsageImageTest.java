package com.github.claudecodegui.usage;

import org.junit.Test;

import javax.imageio.ImageIO;
import java.awt.datatransfer.DataFlavor;
import java.awt.datatransfer.UnsupportedFlavorException;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.file.Files;
import java.util.Base64;

import static org.junit.Assert.*;

public class UsageImageTest {
    private static String encoded(int width, int height) throws IOException {
        var raster = new BufferedImage(width, height, BufferedImage.TYPE_INT_ARGB);
        raster.setRGB(0, 0, 0xffc66f4f);
        var bytes = new ByteArrayOutputStream();
        ImageIO.write(raster, "png", bytes);
        return Base64.getEncoder().encodeToString(bytes.toByteArray());
    }

    @Test
    public void clipboardAndFileUseSamePoster() throws Exception {
        var poster = UsageImage.decode(encoded(1260, 1848));
        assertArrayEquals(new DataFlavor[]{DataFlavor.imageFlavor}, poster.getTransferDataFlavors());
        assertEquals(0xffc66f4f, poster.getTransferData(DataFlavor.imageFlavor).getRGB(0, 0));
        assertThrows(UnsupportedFlavorException.class, () -> poster.getTransferData(DataFlavor.stringFlavor));
        var file = Files.createTempFile("usage-test", ".png");
        try {
            poster.save(file);
            var saved = ImageIO.read(file.toFile());
            assertEquals(1848, saved.getHeight());
            assertEquals(0xffc66f4f, saved.getRGB(0, 0));
        } finally {
            Files.deleteIfExists(file);
        }
    }

    @Test
    public void rejectsInvalidPayloads() {
        assertThrows(IllegalArgumentException.class, () -> UsageImage.decode("not base64"));
        assertThrows(IOException.class, () -> UsageImage.decode("YWJj"));
        assertThrows(IOException.class, () -> UsageImage.decode("a".repeat(4_000_001)));
        assertThrows(IOException.class, () -> UsageImage.decode(encoded(1260, 2201)));
        assertThrows(IOException.class, () -> UsageImage.decode(encoded(20, 1600)));
    }
}
