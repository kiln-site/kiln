package main

import (
	"bufio"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
)

// Tempo's MinIO client signs a chain of 64 KiB chunks over HTTP. Verify
// each before releasing its bytes. The provider receives plain data over
// TLS and a fresh signature with the decoded length.
const streaming = "STREAMING-AWS4-HMAC-SHA256-PAYLOAD"

type upload struct {
	io.Closer
	source           *bufio.Reader
	key              []byte
	prefix, previous string
	remaining        int64
	data             []byte
}

func decodeUpload(r *http.Request, fields []string, secret string) bool {
	n, err := strconv.ParseInt(r.Header.Get("X-Amz-Decoded-Content-Length"), 10, 64)
	if err != nil || n <= 0 || n >= r.ContentLength || !strings.Contains(";"+fields[3]+";", ";x-amz-decoded-content-length;") {
		return false
	}
	scope := fields[2] + "/us-east-1/s3/aws4_request"
	r.Body = &upload{Closer: r.Body, source: bufio.NewReader(r.Body), key: signingKey(secret, scope), prefix: "AWS4-HMAC-SHA256-PAYLOAD\n" + r.Header.Get("X-Amz-Date") + "\n" + scope + "\n", previous: fields[4], remaining: n}
	r.ContentLength = n
	r.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	r.Header.Del("Content-Encoding")
	return true
}
func (u *upload) chunk() ([]byte, error) {
	header, err := u.source.ReadSlice('\n')
	if err != nil || !strings.HasSuffix(string(header), "\r\n") {
		return nil, io.ErrUnexpectedEOF
	}
	size, sig, ok := strings.Cut(string(header[:len(header)-2]), ";chunk-signature=")
	n, err := strconv.ParseUint(size, 16, 32)
	if !ok || err != nil || n > 1<<20 || int64(n) > u.remaining || (n == 0) != (u.remaining == 0) {
		return nil, io.ErrUnexpectedEOF
	}
	data := make([]byte, n+2)
	if _, err = io.ReadFull(u.source, data); err != nil || string(data[n:]) != "\r\n" {
		return nil, io.ErrUnexpectedEOF
	}
	msg := fmt.Sprintf("%s%s\n%x\n%x", u.prefix, u.previous, sha256.Sum256(nil), sha256.Sum256(data[:n]))
	got, err := hex.DecodeString(sig)
	if err != nil || !hmac.Equal(got, mac(u.key, msg)) {
		return nil, io.ErrUnexpectedEOF
	}
	u.previous = sig
	u.remaining -= int64(n)
	return data[:n], nil
}
func (u *upload) Read(p []byte) (int, error) {
	if len(u.data) == 0 {
		if u.remaining == 0 {
			return 0, io.EOF
		}
		data, err := u.chunk()
		if err != nil {
			return 0, err
		}
		if u.remaining == 0 {
			if _, err = u.chunk(); err != nil {
				return 0, err
			}
			if _, err = u.source.ReadByte(); err != io.EOF {
				return 0, io.ErrUnexpectedEOF
			}
		}
		u.data = data
	}
	n := copy(p, u.data)
	u.data = u.data[n:]
	return n, nil
}
