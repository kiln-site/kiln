package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
)

func save(t *testing.T, s *store, clients []snapshot) {
	t.Helper()
	data, err := json.Marshal(clients)
	if err != nil {
		t.Fatal(err)
	}
	block, _ := aes.NewCipher(s.key)
	aead, _ := cipher.NewGCM(block)
	nonce := make([]byte, aead.NonceSize())
	rand.Read(nonce)
	sealed := aead.Seal(nonce, nonce, data, []byte("kiln-storage-v1"))
	if err = os.WriteFile(s.path+".tmp", []byte(base64.StdEncoding.EncodeToString(sealed)), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Rename(s.path+".tmp", s.path); err != nil {
		t.Fatal(err)
	}
}

func TestIsolationAndOfflineRestart(t *testing.T) {
	const id = "aaaaaaaaaaaa"
	const secret = "local-secret"
	origin := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.Header.Get("Authorization"), "Credential=provider/") {
			t.Error("wrong upstream authorization")
		}
		switch r.URL.Path {
		case "/shared/logs/compacted":
			if r.Method != "PUT" || r.Header.Get("X-Amz-Copy-Source") != "/shared/logs/tenant/meta.json" {
				t.Error("copy outside grant")
			}
			io.WriteString(w, "<CopyObjectResult><ETag>test-tag</ETag><Bucket>shared</Bucket></CopyObjectResult>")
		case "/shared":
			if r.URL.Query().Get("prefix") != "logs/rules/" {
				t.Error("unscoped listing")
			}
			io.WriteString(w, "<ListBucketResult><Contents><Key>logs/rules/one</Key><Owner><ID>provider-owner</ID></Owner></Contents></ListBucketResult>")
		case "/shared/logs/index":
			if r.Method != "GET" {
				t.Error("read-only grant changed storage")
			}
			io.WriteString(w, "data")
		default:
			t.Error("unexpected provider target", r.URL.Path)
		}
	}))
	defer origin.Close()
	s := &store{path: filepath.Join(t.TempDir(), "state"), key: make([]byte, 32)}
	rand.Read(s.key)
	clients := []snapshot{{Destinations: []destination{{ID: "d", Kind: "s3", AccessKeyID: "provider", SecretAccessKey: "upstream-only", Endpoint: origin.URL, Region: "us-east-1", Bucket: "shared", ForcePathStyle: true, AllowPrivateNetwork: true}}, Grants: []grant{{AppID: id, DestinationID: "d", Path: "logs", Secret: secret, ReadOnly: true}}}}
	save(t, s, clients)
	g := newGate(s)
	g.private = origin.Client()
	check := func(method, target, key string, expected int, conditions ...string) string {
		t.Helper()
		req := httptest.NewRequest(method, "http://gate"+target, nil)
		req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
		for _, name := range conditions {
			header, value, ok := strings.Cut(name, ":")
			if !ok {
				value = "*"
			}
			req.Header.Set(header, value)
		}
		err := signer().SignHTTP(req.Context(), aws.Credentials{AccessKeyID: id, SecretAccessKey: key}, req, "UNSIGNED-PAYLOAD", "s3", "us-east-1", time.Now())
		if err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		g.ServeHTTP(w, req)
		if w.Code != expected {
			t.Errorf("%s %s got %d, want %d", method, target, w.Code, expected)
		}
		return w.Body.String()
	}
	for _, suffix := range []string{"", "/"} {
		body := check("GET", "/kiln-data"+suffix+"?list-type=2&delimiter=&prefix=rules%2F", secret, 200)
		if strings.Contains(body, "provider-owner") || strings.Contains(body, "logs/") || !strings.Contains(body, "<Key>rules/one</Key>") {
			t.Error("listing leaked the real path or lost the file")
		}
	}
	body := check("GET", "/kiln-data?list-type=2&fetch-owner=true&encoding-type=url&prefix=rules%2F&start-after=rules%2F000", secret, 200)
	if strings.Contains(body, "provider-owner") || !strings.Contains(body, "<Owner><ID>kiln-data</ID></Owner>") {
		t.Fatal("wrong virtual owner")
	}
	check("GET", "/kiln-data/index", "wrong", 403)
	check("DELETE", "/kiln-data/index", secret, 403)
	check("GET", "/other/index", secret, 403)
	check("GET", "/kiln-data/%2E%2E/other", secret, 403)
	for _, path := range []string{"../backups", "%252e%252e/f", "dir%5Cfile", "/index", "x//y", "x/./b"} {
		check("GET", "/kiln-data/"+path, secret, 400)
	}
	check("GET", "/kiln-data/index", secret, 200)
	g = newGate(&store{path: s.path, key: s.key})
	g.private = origin.Client()
	check("GET", "/kiln-data/index", secret, 200)
	clients[0].Grants[0].ReadOnly = false
	save(t, s, clients)
	for _, tc := range []struct{ method, path string }{
		{"PUT", "/index?tagging"}, {"DELETE", "/index?tagging"}, {"GET", "/index?versionId=old"},
		{"PUT", "/index?partNumber=1"}, {"POST", "/index?uploads&uploadId=other"},
		{"DELETE", "/index?uploadId=test&partNumber=1"}, {"GET", "?uploads"}, {"HEAD", "?acl"},
	} {
		check(tc.method, "/kiln-data"+tc.path, secret, 400)
	}
	check("PUT", "/kiln-data/index", secret, 400, "If-None-Match")
	check("DELETE", "/kiln-data/index", secret, 400, "If-Match")
	check("GET", "/kiln-data/index?x-id=GetObject", secret, 200)
	for _, source := range []string{"shared/backups", "/kiln-data/../backups", "kiln-data/%2e%2e/tempo", "kiln-data/tenant%252Fkey", "kiln-data/key?versionId=2"} {
		check("PUT", "/kiln-data/compacted", secret, 400, "X-Amz-Copy-Source:"+source)
	}
	for _, source := range []string{"kiln-data/tenant/meta.json", "/kiln-data/tenant/meta.json"} {
		result := check("PUT", "/kiln-data/compacted", secret, 200, "X-Amz-Copy-Source:"+source)
		if strings.Contains(result, "shared") || !strings.Contains(result, "test-tag") {
			t.Error("invalid copy response")
		}
	}
	save(t, s, []snapshot{})
	check("GET", "/kiln-data/index", secret, 403)
	save(t, s, clients)
	check("GET", "/kiln-data/index", secret, 200)
	save(t, &store{path: s.path, key: make([]byte, 32)}, clients)
	check("GET", "/kiln-data/index", secret, 403)
}

func TestSignedChunks(t *testing.T) {
	const scope = "20261201/us-east-1/s3/aws4_request"
	const stamp = "20261201T010203Z"
	const seed = "initial"
	previous := seed
	body := ""
	for _, part := range []string{"hello", " world", ""} {
		msg := fmt.Sprintf("AWS4-HMAC-SHA256-PAYLOAD\n%s\n%s\n%s\n%x\n%x", stamp, scope, previous, sha256.Sum256(nil), sha256.Sum256([]byte(part)))
		previous = fmt.Sprintf("%x", mac(signingKey("secret", scope), msg))
		body += fmt.Sprintf("%x;chunk-signature=%s\r\n%s\r\n", len(part), previous, part)
	}
	for _, value := range []string{body, strings.Replace(body, "hello", "hELLo", 1), body[:len(body)-10], body + "extra"} {
		r := httptest.NewRequest("PUT", "/kiln-data/data", strings.NewReader(value))
		r.Header.Set("X-Amz-Date", stamp)
		r.Header.Set("X-Amz-Decoded-Content-Length", "11")
		if !decodeUpload(r, []string{"", "", "20261201", "x-amz-decoded-content-length", seed}, "secret") {
			t.Fatal("valid header rejected")
		}
		got, err := io.ReadAll(r.Body)
		if value == body && (err != nil || string(got) != "hello world") {
			t.Fatal("lost bytes")
		}
		if value != body && (err == nil || len(got) >= 11) {
			t.Fatal("forwarded invalid upload")
		}
	}
}
