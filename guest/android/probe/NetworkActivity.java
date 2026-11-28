// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors
package dev.unkernel.probe;

import android.app.Activity;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Log;
import android.widget.TextView;
import java.net.URL;
import javax.net.ssl.HttpsURLConnection;

public final class NetworkActivity extends Activity {
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        TextView result = new TextView(this);
        result.setTextSize(16);
        result.setPadding(16, 16, 16, 16);
        result.setText("Waiting for Android networking…");
        setContentView(result);
        new Thread(() -> {
            ConnectivityManager cm = getSystemService(ConnectivityManager.class);
            NetworkCapabilities caps = null;
            for (int i = 0; i < 45; i++) {
                Network active = cm.getActiveNetwork();
                caps = active == null ? null : cm.getNetworkCapabilities(active);
                if (caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) break;
                SystemClock.sleep(1000);
            }
            boolean ethernet = caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET);
            boolean validated = caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
            String stateText = "Ethernet: " + ethernet + "\nAndroid internet validated: " + validated;
            String response;
            try {
                HttpsURLConnection request = (HttpsURLConnection) new URL("https://www.google.com/generate_204").openConnection();
                request.setConnectTimeout(8000);
                request.setReadTimeout(8000);
                request.setInstanceFollowRedirects(false);
                try {
                    response = "Connectivity check: HTTPS " + request.getResponseCode();
                } finally {
                    request.disconnect();
                }
            } catch (Exception error) {
                response = "HTTPS failed: " + error;
            }
            final String report = stateText + "\n" + response;
            Log.i("UnkernelNetProbe", report.replace('\n', ';'));
            runOnUiThread(() -> result.setText(report));
        }, "network-probe").start();
    }
}
