package main

import (
	"crypto/aes"
	"crypto/cipher"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"sync"
)

// The Relay atomically replaces the entire encrypted file. Re-read it on
// inode change, including after an offline restart. Never serve stale grants
// if the replacement cannot be authenticated.
type store struct {
	path   string
	key    []byte
	mu     sync.Mutex
	loaded os.FileInfo
	grants map[string]grant
}
type destination struct {
	ID, Kind, Endpoint, Region, Bucket, AccessKeyID, SecretAccessKey string
	ForcePathStyle, AllowPrivateNetwork                              bool
}
type grant struct {
	AppID, DestinationID, Secret, Path string
	ReadOnly                           bool
	provider                           destination
}
type snapshot struct {
	Destinations []destination
	Grants       []grant
}

func (s *store) lookup(id string) (grant, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	info, err := os.Stat(s.path)
	if err != nil {
		return grant{}, false
	}
	if s.loaded == nil || !os.SameFile(info, s.loaded) || !info.ModTime().Equal(s.loaded.ModTime()) || info.Size() != s.loaded.Size() {
		grants, err := s.load()
		if err != nil {
			return grant{}, false
		}
		s.loaded, s.grants = info, grants
	}
	g, ok := s.grants[id]
	return g, ok
}

func (s *store) load() (map[string]grant, error) {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		return nil, err
	}
	data, err := base64.StdEncoding.DecodeString(string(raw))
	if err != nil || len(data) < 28 {
		return nil, errors.New("invalid storage file")
	}
	block, err := aes.NewCipher(s.key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	plain, err := aead.Open(nil, data[:12], data[12:], []byte("kiln-storage-v1"))
	if err != nil {
		return nil, err
	}
	var clients []snapshot
	if err = json.Unmarshal(plain, &clients); err != nil {
		return nil, err
	}
	result := make(map[string]grant)
	for _, client := range clients {
		providers := make(map[string]destination)
		for _, d := range client.Destinations {
			providers[d.ID] = d
		}
		for _, g := range client.Grants {
			d, ok := providers[g.DestinationID]
			if _, duplicate := result[g.AppID]; duplicate || !ok || d.Kind != "s3" || g.Path == "" || !relative(g.Path) {
				return nil, errors.New("invalid grant")
			}
			g.provider = d
			result[g.AppID] = g
		}
	}
	return result, nil
}
