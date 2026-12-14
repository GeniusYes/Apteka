package kz.family.apteka;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.util.Base64;

import androidx.activity.result.ActivityResult;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import com.google.mlkit.genai.common.DownloadCallback;
import com.google.mlkit.genai.common.FeatureStatus;
import com.google.mlkit.genai.common.GenAiException;
import com.google.mlkit.genai.prompt.GenerateContentRequest;
import com.google.mlkit.genai.prompt.GenerateContentResponse;
import com.google.mlkit.genai.prompt.Generation;
import com.google.mlkit.genai.prompt.TextPart;
import com.google.mlkit.genai.prompt.java.GenerativeModelFutures;
import com.google.mlkit.vision.documentscanner.GmsDocumentScanner;
import com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions;
import com.google.mlkit.vision.documentscanner.GmsDocumentScanning;
import com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;

import org.json.JSONObject;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * StarMed: сканер документов (ML Kit Document Scanner), Gemini Nano на устройстве (ML Kit GenAI Prompt API),
 * открытие и отправка файлов. Всё бесплатно и работает на телефоне.
 */
@CapacitorPlugin(name = "StarScan")
public class StarScanPlugin extends Plugin {
    private ActivityResultLauncher<IntentSenderRequest> launcher;
    private PluginCall pending;
    private final ExecutorService bg = Executors.newSingleThreadExecutor();
    private GenerativeModelFutures model;

    @Override
    public void load() {
        launcher = getActivity().registerForActivityResult(new ActivityResultContracts.StartIntentSenderForResult(), this::onScanned);
    }

    @PluginMethod
    public void scan(PluginCall call) {
        GmsDocumentScannerOptions options = new GmsDocumentScannerOptions.Builder()
                .setGalleryImportAllowed(true)
                .setPageLimit(call.getInt("pageLimit", 20))
                .setResultFormats(GmsDocumentScannerOptions.RESULT_FORMAT_JPEG, GmsDocumentScannerOptions.RESULT_FORMAT_PDF)
                .setScannerMode(GmsDocumentScannerOptions.SCANNER_MODE_FULL)
                .build();
        GmsDocumentScanner scanner = GmsDocumentScanning.getClient(options);
        scanner.getStartScanIntent(getActivity())
                .addOnSuccessListener(sender -> {
                    pending = call;
                    launcher.launch(new IntentSenderRequest.Builder(sender).build());
                })
                .addOnFailureListener(e -> call.reject("Сканер недоступен: " + e.getMessage()));
    }

    private void onScanned(ActivityResult r) {
        final PluginCall call = pending;
        pending = null;
        if (call == null) return;
        if (r.getResultCode() != Activity.RESULT_OK || r.getData() == null) {
            JSObject o = new JSObject();
            o.put("cancelled", true);
            call.resolve(o);
            return;
        }
        final GmsDocumentScanningResult res = GmsDocumentScanningResult.fromActivityResultIntent(r.getData());
        bg.execute(() -> {
            try {
                File dir = new File(getContext().getCacheDir(), "scans");
                clean(dir);
                dir.mkdirs();
                String stamp = String.valueOf(System.currentTimeMillis());
                JSObject o = new JSObject();
                JSArray pages = new JSArray();
                if (res != null && res.getPages() != null) {
                    List<GmsDocumentScanningResult.Page> list = res.getPages();
                    for (int i = 0; i < list.size(); i++) {
                        File f = new File(dir, "scan_" + stamp + "_" + (i + 1) + ".jpg");
                        copy(list.get(i).getImageUri(), f);
                        pages.put(Uri.fromFile(f).toString());
                    }
                }
                o.put("pages", pages);
                if (res != null && res.getPdf() != null) {
                    File f = new File(dir, "scan_" + stamp + ".pdf");
                    copy(res.getPdf().getUri(), f);
                    o.put("pdf", Uri.fromFile(f).toString());
                    o.put("pageCount", res.getPdf().getPageCount());
                }
                call.resolve(o);
            } catch (Exception e) {
                call.reject("Не удалось сохранить скан: " + e.getMessage());
            }
        });
    }

    /** Gemini Nano: status = 0 недоступен, 1 можно скачать, 2 скачивается, 3 готов (как FeatureStatus). */
    @PluginMethod
    public void nano(PluginCall call) {
        final String prompt = call.getString("prompt", "");
        bg.execute(() -> {
            JSObject o = new JSObject();
            try {
                if (model == null) model = GenerativeModelFutures.from(Generation.INSTANCE.getClient());
                int st = model.checkStatus().get(20, TimeUnit.SECONDS);
                o.put("status", st);
                if (st == FeatureStatus.AVAILABLE && prompt.length() > 0) {
                    GenerateContentRequest.Builder b = new GenerateContentRequest.Builder(new TextPart(prompt));
                    b.setTemperature(0.1f);
                    GenerateContentResponse resp = model.generateContent(b.build()).get(90, TimeUnit.SECONDS);
                    o.put("text", resp.getCandidates().get(0).getText());
                } else if (st == FeatureStatus.DOWNLOADABLE) {
                    try {
                        model.download(new DownloadCallback() {
                            @Override public void onDownloadStarted(long bytes) { }
                            @Override public void onDownloadProgress(long bytes) { }
                            @Override public void onDownloadCompleted() { }
                            @Override public void onDownloadFailed(GenAiException e) { }
                        });
                    } catch (Throwable ignored) { }
                }
            } catch (Throwable e) {
                o.put("error", String.valueOf(e.getMessage()));
            }
            call.resolve(o);
        });
    }

    /** Отправить несколько файлов разом (выделение в списке «Анализов»). */
    @PluginMethod
    public void shareMany(PluginCall call) {
        final JSArray arr = call.getArray("files", new JSArray());
        bg.execute(() -> {
            try {
                File dir = new File(getContext().getCacheDir(), "share");
                clean(dir);
                dir.mkdirs();
                ArrayList<Uri> uris = new ArrayList<>();
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.getJSONObject(i);
                    String name = o.optString("name", "document" + i + ".pdf").replaceAll("[\\\\/:*?\"<>|]", " ");
                    File f = new File(dir, name);
                    try (OutputStream out = new FileOutputStream(f)) { out.write(Base64.decode(o.optString("data", ""), Base64.DEFAULT)); }
                    uris.add(FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f));
                }
                Intent it = new Intent(Intent.ACTION_SEND_MULTIPLE);
                it.setType("*/*");
                it.putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris);
                it.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                final Intent go = Intent.createChooser(it, "Отправить документы");
                getActivity().runOnUiThread(() -> {
                    try { getActivity().startActivity(go); call.resolve(); }
                    catch (ActivityNotFoundException e) { call.reject("Нет программы, чтобы отправить файлы"); }
                });
            } catch (Exception e) {
                call.reject("Не получилось подготовить файлы: " + e.getMessage());
            }
        });
    }

    /** Открыть файл в программе для просмотра (share=false) или отправить в мессенджер (share=true). */
    @PluginMethod
    public void open(PluginCall call) {
        final String data = call.getString("data", "");
        final String name = call.getString("name", "document.pdf").replaceAll("[\\\\/:*?\"<>|]", " ");
        final String mime = call.getString("mime", "application/pdf");
        final boolean share = Boolean.TRUE.equals(call.getBoolean("share", false));
        bg.execute(() -> {
            try {
                File dir = new File(getContext().getCacheDir(), "share");
                clean(dir);
                dir.mkdirs();
                File f = new File(dir, name);
                try (OutputStream out = new FileOutputStream(f)) { out.write(Base64.decode(data, Base64.DEFAULT)); }
                Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
                Intent it;
                if (share) {
                    it = new Intent(Intent.ACTION_SEND);
                    it.setType(mime);
                    it.putExtra(Intent.EXTRA_STREAM, uri);
                    it.putExtra(Intent.EXTRA_SUBJECT, name);
                    it.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    it = Intent.createChooser(it, "Отправить документ");
                } else {
                    it = new Intent(Intent.ACTION_VIEW);
                    it.setDataAndType(uri, mime);
                    it.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                }
                final Intent go = it;
                getActivity().runOnUiThread(() -> {
                    try {
                        getActivity().startActivity(go);
                        call.resolve();
                    } catch (ActivityNotFoundException e) {
                        call.reject("На телефоне нет программы, чтобы открыть этот файл");
                    }
                });
            } catch (Exception e) {
                call.reject("Не удалось открыть файл: " + e.getMessage());
            }
        });
    }

    private void copy(Uri from, File to) throws Exception {
        try (InputStream in = getContext().getContentResolver().openInputStream(from); OutputStream out = new FileOutputStream(to)) {
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        }
    }

    private static void clean(File dir) {
        File[] fs = dir.listFiles();
        if (fs != null) for (File f : fs) f.delete();
    }
}
