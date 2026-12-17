package com.burgonomics;

import static org.junit.Assert.assertEquals;

import android.content.Context;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * Guards the Android application id on a real device.
 *
 * <p>The Capacitor template shipped this test asserting its own sample package,
 * which is not the id this app publishes and not the id Firebase registers in
 * {@code google-services.json}. A wrong value here either fails the build for no
 * reason or, worse, hides a real mismatch between {@code applicationId} in
 * {@code app/build.gradle} and the Firebase Android client. The assertion below
 * compares the running package against that published id, so a namespace
 * regression surfaces in instrumented testing instead of in a signed artifact.
 */
@RunWith(AndroidJUnit4.class)
public class ApplicationIdInstrumentedTest {

    @Test
    public void packageNameMatchesApplicationId() {
        Context appContext = InstrumentationRegistry.getInstrumentation().getTargetContext();

        assertEquals("com.burgonomics", appContext.getPackageName());
    }
}
